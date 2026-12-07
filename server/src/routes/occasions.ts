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
import { authenticate } from '../middleware/auth';
import { pushProfileToSites } from '../services/profileSync';
import { refreshSankalpFromPerson } from '../services/sankalpDays';
import { upsertLead } from './crm';

const router = Router();
router.use(authenticate);

const SITES = `('hkmv','annadan')`;
const TODAY = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;

/** Donors who gave through either site. live_* leaves out test donors and gifts hidden from DRM. */
const SITE_DONORS = `live_people p
  WHERE EXISTS (SELECT 1 FROM live_donations d WHERE d.person_id = p.id AND d.source_site IN ${SITES})`;

/** The next time this month-and-day comes round, today counting. 29 Feb is kept on 28 Feb in other years. */
const nextOn = (col: string) => `(
  SELECT CASE WHEN c >= ${TODAY} THEN c ELSE c + interval '1 year' END::date
    FROM (SELECT make_date(
            extract(year FROM ${TODAY})::int,
            extract(month FROM ${col})::int,
            LEAST(extract(day FROM ${col})::int, 28)) AS c) x)`;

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
    // SITE_DONORS ends in a WHERE clause, so the lateral join goes after it through a wrapper.
    const part = (k: 'birthday' | 'anniversary', col: string) => `
      SELECT p.id, p.name, p.phone, '${k}' AS kind, p.${col} AS original, ${nextOn('p.' + col)} AS next_on,
             g.last_seva, g.last_gift_at, g.gifts, g.lifetime_total
        FROM (SELECT p.* FROM ${SITE_DONORS} AND p.${col} IS NOT NULL) p ${LAST_GIFT}`;
    const parts = [kind !== 'anniversary' ? part('birthday', 'date_of_birth') : '', kind !== 'birthday' ? part('anniversary', 'anniversary_date') : '']
      .filter(Boolean)
      .join(' UNION ALL ');
    const rows = (await pool.query(
      `SELECT *, (next_on - ${TODAY})::int AS days_until,
              CASE WHEN extract(year FROM original) BETWEEN 1920 AND extract(year FROM ${TODAY}) - 1
                   THEN extract(year FROM next_on)::int - extract(year FROM original)::int END AS years
         FROM (${parts}) u
        WHERE next_on - ${TODAY} <= $1
        ORDER BY next_on, name
        LIMIT 600`,
      [days]
    )).rows;

    const cover = (await pool.query(
      `SELECT COUNT(*)::int AS donors,
              COUNT(*) FILTER (WHERE p.date_of_birth IS NOT NULL)::int AS with_birthday,
              COUNT(*) FILTER (WHERE p.anniversary_date IS NOT NULL)::int AS with_anniversary
         FROM ${SITE_DONORS}`
    )).rows[0];
    res.json({ days, rows, coverage: cover });
  } catch (err) {
    console.error('occasions.upcoming error:', err);
    res.status(500).json({ error: 'Could not load the occasions.' });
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

export default router;
