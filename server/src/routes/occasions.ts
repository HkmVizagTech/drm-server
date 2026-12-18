// Donor birthdays and wedding anniversaries: who is coming up, and who still has no date saved.
//
// WHOSE DATES THESE ARE
// Only donors who came through the temple's two sites (harekrishnavizag.org and annadan) and have given a gift
// there. The Sankalpam list belongs to the devotees' own work and is left out of every query here.
//
// WHY ITS OWN ROUTER
// /api/people is read-only for callers, but a caller is the person who hears the birthday on a call, so this is
// the one place a caller may write - and it writes only the two dates, nothing else about the donor.
//
// DATES WITHOUT A YEAR
// A donor who gives only the day and month is stored with some year; the age ("turning 60") is shown only when
// the year looks real.

import { Router } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { pushProfileToSites } from '../services/profileSync';
import { refreshSankalpFromPerson } from '../services/sankalpDays';
import { upsertLead } from './crm';
import { BulkError } from '../services/waBulkSend';
import {
  campaignsOf, ensureBirthdayLink, getGreetingSettings, saveGreetingSettings, shareLinkFor, sendTestGreeting, sendTodaysGreetings, todaysGreetings, usableTemplates,
} from '../services/birthdayGreetings';

const router = Router();
router.use(authenticate);

const SITES = `('hkmv','annadan')`;
const TODAY = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;

/** Only donors who have given this much in all are on the birthdays screen. */
const MIN_GIVEN = 2000;

/** Donors who gave through either site and Rs 2,000 or more in all. live_* leaves out test donors and gifts hidden from DRM. */
const SITE_DONORS = `live_people p
  WHERE EXISTS (SELECT 1 FROM live_donations d WHERE d.person_id = p.id AND d.source_site IN ${SITES})
    AND (SELECT COALESCE(SUM(d.amount), 0) FROM live_donations d WHERE d.person_id = p.id) >= ${MIN_GIVEN}`;

/** Birthdays shown after they have passed, so a caller can follow up a donor who has not given yet. */
const DAYS_BACK = 3;

/** The first time this month-and-day falls on or after DAYS_BACK days ago. 29 Feb is kept on 28 Feb in other years. */
const nextOn = (col: string) => `(
  SELECT MIN(c) FROM (
    SELECT make_date(y, extract(month FROM ${col})::int, LEAST(extract(day FROM ${col})::int, 28)) AS c
      FROM generate_series(extract(year FROM ${TODAY})::int - 1, extract(year FROM ${TODAY})::int + 1) AS y) x
   WHERE c >= ${TODAY} - ${DAYS_BACK})`;

const LAST_GIFT = `
  LEFT JOIN LATERAL (
    SELECT COALESCE(NULLIF(btrim(d.purpose), ''), 'Donation') AS last_seva, d.created_at AS last_gift_at,
           COUNT(*) OVER ()::int AS gifts, SUM(d.amount) OVER () AS lifetime_total
      FROM live_donations d WHERE d.person_id = p.id ORDER BY d.created_at DESC LIMIT 1
  ) g ON TRUE`;

const clampDays = (v: unknown) => Math.min(366, Math.max(1, Number(v) || 30));

// Birthdays and anniversaries in the next N days, soonest first.
router.get('/upcoming', async (req, res) => {
  const days = clampDays(req.query.days);
  const kind = req.query.kind === 'birthday' || req.query.kind === 'anniversary' ? String(req.query.kind) : 'all';
  try {
    const linkId = await ensureBirthdayLink();
    const settings = await getGreetingSettings();
    // SITE_DONORS ends in a WHERE clause, so the lateral join goes after it through a wrapper.
    const part = (k: 'birthday' | 'anniversary', col: string) => `
      SELECT p.id, p.name, p.phone, '${k}' AS kind, p.${col} AS original, ${nextOn('p.' + col)} AS next_on,
             g.last_seva, g.last_gift_at, g.gifts, g.lifetime_total
        FROM (SELECT p.* FROM ${SITE_DONORS} AND p.${col} IS NOT NULL) p ${LAST_GIFT}`;
    const parts = [kind !== 'anniversary' ? part('birthday', 'date_of_birth') : '', kind !== 'birthday' ? part('anniversary', 'anniversary_date') : '']
      .filter(Boolean)
      .join(' UNION ALL ');
    const rows = (await pool.query(
      `SELECT u.*, (u.next_on - ${TODAY})::int AS days_until,
              CASE WHEN extract(year FROM u.original) BETWEEN 1920 AND extract(year FROM ${TODAY}) - 1
                   THEN extract(year FROM u.next_on)::int - extract(year FROM u.original)::int END AS years,
              gr.greeted_at, gr.greet_status, COALESCE(lk.link_gifts, 0) AS link_gifts, COALESCE(lk.link_amount, 0) AS link_amount,
              sent.link_sent_at, sent.link_sent_by, rg.recent_gift_amount, rg.recent_gift_at
         FROM (${parts}) u
         -- Was the donor sent the WhatsApp greeting on this birthday, and did it arrive?
         LEFT JOIN LATERAL (
           SELECT g.created_at AS greeted_at, COALESCE(r.status, 'pending') AS greet_status
             FROM birthday_greetings g
             LEFT JOIN wa_bulk_recipients r ON r.send_id = g.send_id AND right(r.phone, 10) = right(u.phone, 10)
            WHERE g.person_id = u.id AND g.sent_on = u.next_on
         ) gr ON TRUE
         -- Gifts made through the birthday link (from the greeting or from a caller) around this birthday.
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS link_gifts, SUM(d.amount) AS link_amount
             FROM live_donations d
            WHERE d.person_id = u.id
              AND (lower(btrim(d.utm_campaign)) = ANY($2::text[])
                   -- a caller's send: the donation comes back carrying that send's own code
                   OR EXISTS (SELECT 1 FROM link_sends ls JOIN leads ld ON ld.id = ls.lead_id
                               WHERE ls.token = d.utm_campaign AND ls.link_id = $3::uuid
                                 AND right(regexp_replace(ld.phone, '\D', '', 'g'), 10) = right(regexp_replace(u.phone, '\D', '', 'g'), 10)))
              AND d.created_at >= (u.next_on::timestamp AT TIME ZONE 'Asia/Kolkata') - interval '1 day'
              AND d.created_at <  (u.next_on::timestamp AT TIME ZONE 'Asia/Kolkata') + interval '15 days'
         ) lk ON TRUE
         -- Any gift in the days before the birthday (or since): a donor who gave on a follow-up needs no link on top.
         LEFT JOIN LATERAL (
           SELECT d.amount AS recent_gift_amount, d.created_at AS recent_gift_at
             FROM live_donations d
            WHERE d.person_id = u.id
              AND d.created_at >= (u.next_on::timestamp AT TIME ZONE 'Asia/Kolkata') - make_interval(days => $4::int)
              AND d.created_at <= now()
            ORDER BY d.created_at DESC LIMIT 1
         ) rg ON TRUE
         -- The newest birthday link a caller sent this donor around this birthday, so nobody sends it twice.
         LEFT JOIN LATERAL (
           SELECT ls.created_at AS link_sent_at, usr.name AS link_sent_by
             FROM link_sends ls
             JOIN leads ld ON ld.id = ls.lead_id
             LEFT JOIN users usr ON usr.id = ls.user_id
            WHERE ls.link_id = $3::uuid
              AND right(regexp_replace(ld.phone, '\D', '', 'g'), 10) = right(regexp_replace(u.phone, '\D', '', 'g'), 10)
              AND ls.created_at >= (u.next_on::timestamp AT TIME ZONE 'Asia/Kolkata') - interval '1 day'
              AND ls.created_at <  (u.next_on::timestamp AT TIME ZONE 'Asia/Kolkata') + interval '15 days'
            ORDER BY ls.created_at DESC LIMIT 1
         ) sent ON TRUE
        WHERE u.next_on - ${TODAY} <= $1
        ORDER BY u.next_on, u.name
        LIMIT 600`,
      [days, campaignsOf(settings), linkId, Math.max(settings.skip_if_gave_days, 1)]
    )).rows;

    const cover = (await pool.query(
      `SELECT COUNT(*)::int AS donors,
              COUNT(*) FILTER (WHERE p.date_of_birth IS NOT NULL)::int AS with_birthday,
              COUNT(*) FILTER (WHERE p.anniversary_date IS NOT NULL)::int AS with_anniversary
         FROM ${SITE_DONORS}`
    )).rows[0];
    // A caller sends the tracked "Birthday wishes" link (its own code per send, credited to them); an admin the normal link.
    res.json({ days, rows, coverage: cover, share_link: shareLinkFor(settings, req.user?.role), birthday_link_id: linkId, skip_if_gave_days: settings.skip_if_gave_days });
  } catch (err) {
    console.error('occasions.upcoming error:', err);
    res.status(500).json({ error: 'Could not load the occasions.' });
  }
});

// What the birthday outreach brought in, like Donor care's "gave since": every gift that came through the birthday link -
// the automatic greeting's (its campaign name) or a caller's send (its own code) - with who sent it, and the totals.
router.get('/results', async (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  try {
    const linkId = await ensureBirthdayLink();
    const settings = await getGreetingSettings();
    const gifts = (await pool.query(
      `SELECT d.id AS gift_id, d.amount, d.created_at, d.purpose, p.id AS person_id, p.name, p.phone,
              usr.name AS sent_by, CASE WHEN ls.token IS NOT NULL THEN 'caller' ELSE 'greeting' END AS via
         FROM live_donations d
         JOIN live_people p ON p.id = d.person_id
         LEFT JOIN link_sends ls ON ls.token = d.utm_campaign AND ls.link_id = $3::uuid
         LEFT JOIN users usr ON usr.id = ls.user_id
        WHERE d.created_at >= now() - make_interval(days => $1::int)
          AND (lower(btrim(d.utm_campaign)) = ANY($2::text[]) OR ls.token IS NOT NULL)
        ORDER BY d.created_at DESC
        LIMIT 500`,
      [days, campaignsOf(settings), linkId]
    )).rows;
    const sent = (await pool.query(
      `SELECT (SELECT COUNT(*) FROM birthday_greetings WHERE skipped IS NULL AND sent_on >= ${TODAY} - $1::int)::int AS greeted,
              (SELECT COUNT(*) FROM birthday_greetings WHERE skipped IS NOT NULL AND sent_on >= ${TODAY} - $1::int)::int AS skipped,
              (SELECT COUNT(*) FROM link_sends WHERE link_id = $2::uuid AND created_at >= now() - make_interval(days => $1::int))::int AS caller_sends`,
      [days, linkId]
    )).rows[0];
    res.json({
      days,
      totals: {
        ...sent,
        gifts: gifts.length,
        amount: gifts.reduce((a, g) => a + Number(g.amount), 0),
        donors: new Set(gifts.map((g) => g.person_id)).size,
      },
      rows: gifts,
    });
  } catch (err) {
    console.error('occasions.results error:', err);
    res.status(500).json({ error: 'Could not load the birthday gifts.' });
  }
});

// Donors with no birthday and/or no anniversary saved, biggest givers first - the ones worth asking.
router.get('/missing', async (req, res) => {
  const which = req.query.missing === 'anniversary' ? 'anniversary' : req.query.missing === 'birthday' ? 'birthday' : 'either';
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
  const page = Math.max(1, Number(req.query.page) || 1);
  const search = String(req.query.search ?? '').trim();
  const cond =
    which === 'birthday' ? 'p.date_of_birth IS NULL' : which === 'anniversary' ? 'p.anniversary_date IS NULL' : '(p.date_of_birth IS NULL OR p.anniversary_date IS NULL)';
  const values: unknown[] = [];
  let s = '';
  if (search) {
    values.push(`%${search}%`);
    s = ` AND (p.name ILIKE $1 OR p.phone ILIKE $1)`;
  }
  try {
    const base = `(SELECT p.* FROM ${SITE_DONORS} AND ${cond}${s}) p`;
    const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM ${base}`, values)).rows[0].n as number;
    const rows = (await pool.query(
      `SELECT p.id, p.name, p.phone, p.date_of_birth, p.anniversary_date, g.last_seva, g.last_gift_at, g.gifts, g.lifetime_total
         FROM ${base} ${LAST_GIFT}
        ORDER BY g.lifetime_total DESC NULLS LAST, p.name
        LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      values
    )).rows;
    res.json({ total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)), rows });
  } catch (err) {
    console.error('occasions.missing error:', err);
    res.status(500).json({ error: 'Could not load the donors.' });
  }
});

/** A date from a date box: empty clears it, anything else must be a real past date. undefined = refused. */
function dateIn(v: unknown): string | null | undefined {
  if (v === null || v === '') return null;
  const s = String(v ?? '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return undefined;
  if (s < '1900-01-01' || d.getTime() > Date.now()) return undefined;
  return s;
}

// Save the birthday and/or anniversary of one donor. Only the dates sent are touched.
router.put('/:id/dates', async (req, res) => {
  const body = req.body ?? {};
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of [['date_of_birth', 'date_of_birth'], ['anniversary_date', 'anniversary_date']] as const) {
    if (!(key in body)) continue;
    const d = dateIn(body[key]);
    if (d === undefined) {
      return res.status(400).json({ error: key === 'date_of_birth' ? 'Enter a valid date of birth.' : 'Enter a valid anniversary date.' });
    }
    values.push(d);
    sets.push(`${col} = $${values.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'Send a birthday or an anniversary.' });
  try {
    values.push(req.params.id);
    const r = await pool.query(
      `UPDATE people SET ${sets.join(', ')}, profile_source = 'drm', updated_at = NOW()
        WHERE id = $${values.length} AND hidden_at IS NULL
        RETURNING *`,
      values
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Donor not found.' });
    // The same follow-through as saving the profile: the sites get the birthday, and an existing Sankalpam entry for
    // this donor picks it up. Neither can fail the save that has already happened.
    void pushProfileToSites(r.rows[0]).catch((e) => console.error('occasions.push error:', e));
    await refreshSankalpFromPerson(pool, String(req.params.id)).catch((e) => console.error('occasions.sankalp error:', (e as Error).message));
    res.json({ id: r.rows[0].id, date_of_birth: r.rows[0].date_of_birth, anniversary_date: r.rows[0].anniversary_date });
  } catch (err) {
    console.error('occasions.save error:', err);
    res.status(500).json({ error: 'Could not save the date.' });
  }
});

// Take a donor to call. Gives back the lead to open on the call screen, so the call is timed, recorded and the
// caller is asked how it went - exactly like a call from the leads or patrons screens, never a bare tel: link.
// Never takes a colleague's lead and never calls someone who asked not to be called.
router.post('/:id/call', async (req, res) => {
  try {
    const me = req.user?.userId ?? null;
    const p = (await pool.query(
      `SELECT p.id, p.name, p.phone, p.email, p.date_of_birth FROM ${SITE_DONORS} AND p.id = $1`, [req.params.id]
    )).rows[0];
    if (!p) return res.status(404).json({ error: 'Donor not found.' });

    const { lead } = await upsertLead(
      { phone: p.phone, name: p.name, email: p.email, source: 'birthday', source_detail: 'Donor birthday call', tags: ['birthday'] },
      me
    );
    const owner = (await pool.query(
      `SELECT l.assigned_to, l.do_not_call, au.name AS owner_name, (au.role = 'caller') AS owner_calls
         FROM leads l LEFT JOIN users au ON au.id = l.assigned_to WHERE l.id = $1`, [lead.id]
    )).rows[0];
    if (owner.do_not_call) return res.status(409).json({ error: 'This person asked not to be called.' });

    const mine = owner.assigned_to === me;
    const free = !owner.assigned_to;
    const parked = owner.assigned_to && owner.owner_calls === false; // an admin holding it
    if (!mine && !free && !parked && req.user?.role !== 'admin') {
      return res.status(409).json({ error: `${owner.owner_name ?? 'Another caller'} is already working with this donor.` });
    }
    if (!mine && me) {
      await pool.query(`UPDATE leads SET assigned_to = $2::uuid, assigned_at = NOW(), updated_at = NOW() WHERE id = $1`, [lead.id, me]);
    }
    res.json({ lead_id: lead.id });
  } catch (err) {
    console.error('occasions.call error:', err);
    res.status(500).json({ error: 'Could not open this donor for a call.' });
  }
});

// ---------------------------------------------------------------- the WhatsApp birthday greeting (admin)

// The setting, the templates it could use, and who was greeted today.
router.get('/greetings', authorize('admin'), async (_req, res) => {
  try {
    const { image_key, ...settings } = await getGreetingSettings();
    const templates = await usableTemplates().catch(() => []);
    res.json({
      settings: { ...settings, has_image: !!image_key },
      templates, today: await todaysGreetings(),
    });
  } catch (err) {
    console.error('occasions.greetings error:', err);
    res.status(500).json({ error: 'Could not load the greeting settings.' });
  }
});

router.put('/greetings', authorize('admin'), async (req, res) => {
  try {
    const b = req.body ?? {};
    const { image_key, ...settings } = await saveGreetingSettings(
      { enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined, template: b.template, language: b.language, greeting_link: typeof b.greeting_link === 'string' ? b.greeting_link : undefined, skip_if_gave_days: b.skip_if_gave_days === undefined ? undefined : Number(b.skip_if_gave_days), utm_campaigns: typeof b.utm_campaigns === 'string' ? b.utm_campaigns : undefined, image: b.image?.base64 ? b.image : undefined },
      req.user?.userId ?? null
    );
    res.json({ settings: { ...settings, has_image: !!image_key } });
  } catch (err) {
    if (err instanceof BulkError) return res.status(400).json({ error: err.message });
    console.error('occasions.greetings save error:', err);
    res.status(500).json({ error: 'Could not save the greeting settings.' });
  }
});

// One greeting to a phone, to see it before switching on.
router.post('/greetings/test', authorize('admin'), async (req, res) => {
  const phone = String(req.body?.phone ?? '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a 10-digit mobile number.' });
  try {
    await sendTestGreeting(phone);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof BulkError) return res.status(400).json({ error: err.message });
    console.error('occasions.greetings test error:', err);
    res.status(500).json({ error: 'Could not send the test.' });
  }
});

// The same check the 5:30 AM job runs, now. Greets today's birthdays that have not been greeted, once.
router.post('/greetings/run', authorize('admin'), async (_req, res) => {
  try {
    res.json(await sendTodaysGreetings());
  } catch (err) {
    console.error('occasions.greetings run error:', err);
    res.status(500).json({ error: err instanceof BulkError ? err.message : 'Could not send the greetings.' });
  }
});

export default router;
