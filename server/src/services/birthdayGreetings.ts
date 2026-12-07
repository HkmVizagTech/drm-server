// A WhatsApp birthday greeting to every donor of the two sites, early on their birthday.
//
// WHO
// Donors who gave through harekrishnavizag.org or the Annadan site and have a birthday saved (the Donor birthdays
// screen is where callers add them). Sankalpam is not used.
//
// WHEN
// 5:30 AM India time every day (utils/cron). A second, quiet check runs every 15 minutes until noon: it finds
// nobody on a normal day, but sends the greeting late if the server was down at 5:30 or a caller saved today's
// birthday this morning. Nobody is greeted after noon.
//
// ONCE A YEAR, EVEN IF IT RUNS TWICE
// A donor is written to birthday_greetings (person, year) BEFORE the message goes out, and only the donors this run
// managed to write are sent to. Two runs at once, a restart, or the 15-minute check can never send twice. If the
// send itself fails the rows are taken back so the next check tries again.
//
// HOW IT SENDS
// As an ordinary DRM bulk send through Flaxxa, so it shows on WhatsApp campaigns with its ticks and failures, lands
// in each donor's chat, and leaves out numbers that asked to stop WhatsApp messages or are marked do-not-call.
//
// THE TEMPLATE
// One approved template with one fill-in ({{1}} = the donor's name). The donation link goes in the template as a
// fixed button, so DRM sends nothing but the name. It may have an image header; the picture is kept in the settings.

import pool from '../db/pool';
import { chatTemplates, loadMedia, saveMedia, MAX_MEDIA_BYTES } from './whatsappChat';
import { BulkError, createBulkSend, startBulkSend, type BulkFile } from './waBulkSend';

const KEY = 'birthday_greetings';
const TODAY = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;

export interface GreetingSettings {
  enabled: boolean;
  template: string;
  language: string;
  image_key: string | null;
  image_mime: string | null;
  image_name: string | null;
  /**
   * The temple's own short link to the donation page, already tagged (UTM). It goes on the template's button in
   * Flaxxa, and is what an admin shares from the birthday screen. A CALLER does not use it: a caller sends the
   * "Birthday wishes" link from Calling's links, and DRM gives every send its own code (link_sends), so the gift
   * counts for that caller - the same as any link they send from the call screen.
   */
  greeting_link: string;
  /** The "Birthday wishes" row in crm_links that callers send. Made on first use. */
  link_id: string | null;
  /**
   * The UTM campaign name the normal link carries, as it arrives on donations (any case). A gift with one of them
   * from a donor around their birthday is "donated through the link". (A caller's send is found by its own code.)
   */
  utm_campaigns: string[];
  /**
   * A donor who gave in the last N days is not sent the greeting: it carries a donation link, and asking someone who
   * gave on a caller's follow-up yesterday looks careless. 0 turns the rule off.
   */
  skip_if_gave_days: number;
}
const DEFAULTS: GreetingSettings = {
  enabled: false, template: '', language: 'en_US', image_key: null, image_mime: null, image_name: null,
  greeting_link: '', link_id: null, utm_campaigns: ['birthday'], skip_if_gave_days: 7,
};

/**
 * HOW A GIFT IS TIED TO THE GREETING
 * The links carry a UTM campaign tag, like the temple's other WhatsApp sends (ekd and the rest). The sites keep it on
 * the donation and DRM syncs it, so a gift with one of the campaign names from that donor shortly after their birthday
 * is "donated through the link".
 */
export const campaignsOf = (s: GreetingSettings): string[] =>
  (s.utm_campaigns?.length ? s.utm_campaigns : DEFAULTS.utm_campaigns).map((c) => c.trim().toLowerCase()).filter(Boolean);

/** The link an admin (or anyone but a caller) shares: the normal one. Callers send their own tracked link instead. */
export const shareLinkFor = (s: GreetingSettings, role: string | undefined): string | null =>
  role === 'caller' ? null : s.greeting_link || null;

const BIRTHDAY_MESSAGE =
  'Hare Krishna {name} 🙏\n\nWishing you a very happy birthday! May Lord Krishna bless you and your family with good health, happiness and devotion.\n\nIf you would like to celebrate by serving the Lord, you can offer a seva here:\n{link}\n\n– {caller}, Hare Krishna Vaikuntham';

/**
 * The link callers send for a birthday, in the same list as their other links (Calling settings, My links). Made once;
 * the admin may edit the wording or the page there. Sending it gives each send its own code, so what the donor gives
 * counts for the caller who sent it.
 */
export async function ensureBirthdayLink(): Promise<string> {
  const s = await getGreetingSettings();
  if (s.link_id) {
    const ok = await pool.query(`SELECT 1 FROM crm_links WHERE id = $1 AND active`, [s.link_id]);
    if (ok.rowCount) return s.link_id;
  }
  // One at a time, so two screens opening together cannot make two links. The row is found by its name first: a
  // settings save that lost the id must not make another.
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('birthday_wishes_link'))`);
    let id: string | undefined = (await c.query(
      `SELECT id FROM crm_links WHERE label = 'Birthday wishes' AND owner_user_id IS NULL AND active ORDER BY created_at LIMIT 1`
    )).rows[0]?.id;
    if (!id) {
      id = (await c.query(
        `INSERT INTO crm_links (label, url, site, seva_name, message, sort_order, utm_source, utm_medium)
         VALUES ('Birthday wishes', 'https://harekrishnavizag.org/donations?utm_source=call&utm_medium=whatsapp', 'hkmv', 'birthday seva', $1, 5, 'call', 'whatsapp')
         RETURNING id`,
        [BIRTHDAY_MESSAGE]
      )).rows[0].id as string;
    }
    await c.query('COMMIT');
    await putSettings({ ...(await getGreetingSettings()), link_id: id }, null);
    return id;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function getGreetingSettings(): Promise<GreetingSettings> {
  const r = await pool.query(`SELECT value FROM crm_settings WHERE key = $1`, [KEY]);
  return { ...DEFAULTS, ...(r.rows[0]?.value ?? {}) };
}

async function putSettings(s: GreetingSettings, userId: string | null) {
  await pool.query(
    `INSERT INTO crm_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [KEY, JSON.stringify(s), userId]
  );
}

/** Templates DRM can send as a greeting: one fill-in (the name), no header or an image header. */
export async function usableTemplates() {
  return (await chatTemplates(true))
    .filter((t) => t.paramCount === 1 && (!t.header || t.header === 'IMAGE'))
    .map((t) => ({ name: t.name, language: t.language, body: t.body, header: t.header }));
}

export async function saveGreetingSettings(
  patch: { enabled?: boolean; template?: string; language?: string; greeting_link?: string; utm_campaigns?: string; skip_if_gave_days?: number; image?: { base64: string; mime: string; filename: string } | null },
  userId: string | null
): Promise<GreetingSettings> {
  const s = await getGreetingSettings();
  if (patch.template !== undefined) {
    s.template = String(patch.template).trim();
    s.language = String(patch.language ?? s.language ?? 'en_US');
  }
  for (const k of ['greeting_link'] as const) {
    if (patch[k] === undefined) continue;
    const l = String(patch[k]).trim();
    if (l) {
      let ok = false;
      try { ok = new URL(l).protocol === 'https:'; } catch { ok = false; }
      if (!ok) throw new BulkError('The link must be a full link starting with https://');
    }
    s[k] = l;
  }
  if (patch.skip_if_gave_days !== undefined) {
    const n = Math.floor(Number(patch.skip_if_gave_days));
    if (!Number.isFinite(n) || n < 0 || n > 90) throw new BulkError('Enter a number of days from 0 to 90.');
    s.skip_if_gave_days = n;
  }
  if (patch.utm_campaigns !== undefined) {
    const list = [...new Set(String(patch.utm_campaigns).split(',').map((c) => c.trim().toLowerCase().slice(0, 120)).filter(Boolean))].slice(0, 10);
    if (!list.length) throw new BulkError('Enter the campaign name the links carry, e.g. birthday.');
    s.utm_campaigns = list;
  }
  if (patch.image) {
    const bytes = Buffer.from(String(patch.image.base64 ?? ''), 'base64');
    if (!bytes.length || bytes.length > MAX_MEDIA_BYTES) throw new BulkError('That picture is empty or too large.');
    if (!/^image\/(jpeg|png)$/.test(patch.image.mime)) throw new BulkError('Use a JPG or PNG picture.');
    const key = await saveMedia(bytes, patch.image.mime, String(patch.image.filename ?? 'birthday.jpg').slice(0, 120));
    if (!key) throw new BulkError('Could not keep the picture. Try again.');
    s.image_key = key; s.image_mime = patch.image.mime; s.image_name = String(patch.image.filename ?? 'birthday.jpg').slice(0, 120);
  }
  if (s.template) {
    const tpl = (await usableTemplates()).find((t) => t.name === s.template && t.language === s.language);
    if (!tpl) throw new BulkError('That template is not approved on WhatsApp, or it needs more than the donor\'s name.');
    if (tpl.header === 'IMAGE' && !s.image_key) throw new BulkError('This template has an image at the top. Attach the picture.');
  }
  if (patch.enabled !== undefined) {
    if (patch.enabled && !s.template) throw new BulkError('Choose the template first.');
    s.enabled = !!patch.enabled;
  }
  await putSettings(s, userId);
  return s;
}

/** "SREEMOYEE UDAYAN ROY" and "ram kumar" read badly in a greeting: Title Case them, leave mixed case alone. */
export function greetingName(name: string): string {
  const n = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (n !== n.toUpperCase() && n !== n.toLowerCase()) return n;
  return n.toLowerCase().replace(/(^|[\s.'-])([a-zఀ-౿])/g, (_m, a, b) => a + b.toUpperCase());
}

export interface Due { id: string; name: string; phone: string; gave_amount: string | null; gave_at: string | null }

/** Donors whose birthday is today (India time) and who have not been greeted this year. 29 Feb counts on 28 Feb in other years. */
export async function dueToday(gaveDays = 0): Promise<Due[]> {
  return (await pool.query(
    `SELECT p.id, p.name, p.phone, rg.amount AS gave_amount, rg.created_at AS gave_at
       FROM live_people p
       -- The latest gift of any kind in the last N days (none when the rule is off).
       LEFT JOIN LATERAL (
         SELECT d.amount, d.created_at FROM live_donations d
          WHERE $1::int > 0 AND d.person_id = p.id AND d.created_at >= now() - make_interval(days => $1::int)
          ORDER BY d.created_at DESC LIMIT 1
       ) rg ON TRUE
      WHERE p.date_of_birth IS NOT NULL
        AND (to_char(p.date_of_birth, 'MM-DD') = to_char(${TODAY}, 'MM-DD')
             OR (to_char(p.date_of_birth, 'MM-DD') = '02-29' AND to_char(${TODAY}, 'MM-DD') = '02-28' AND extract(year FROM ${TODAY})::int % 4 <> 0))
        AND EXISTS (SELECT 1 FROM live_donations d WHERE d.person_id = p.id AND d.source_site IN ('hkmv','annadan'))
        AND NOT EXISTS (SELECT 1 FROM birthday_greetings g WHERE g.person_id = p.id AND g.year = extract(year FROM ${TODAY})::int)
      ORDER BY p.name`,
    [gaveDays]
  )).rows;
}

export type Sender = (recipients: { phone: string; name: string; params: string[] }[], s: GreetingSettings) => Promise<string | null>;

/** The real send: a bulk send of the template, picture attached when it has one. Returns the send's id. */
const sendForReal: Sender = async (recipients, s) => {
  let file: BulkFile | null = null;
  if (s.image_key) {
    const bytes = await loadMedia(s.image_key);
    if (!bytes) throw new BulkError('The birthday picture could not be read. Attach it again.');
    file = { bytes, mime: s.image_mime ?? 'image/jpeg', filename: s.image_name ?? 'birthday.jpg' };
  }
  const day = (await pool.query(`SELECT to_char(${TODAY}, 'DD Mon YYYY') AS d`)).rows[0].d;
  const made = await createBulkSend({ name: `Birthday greetings - ${day}`, template: s.template, language: s.language, recipients, file }, null);
  await startBulkSend(made.id);
  return made.id;
};

let running = false;

/** One check. Safe to call as often as you like: a donor is greeted once a year. */
export async function sendTodaysGreetings(send: Sender = sendForReal): Promise<{ sent: number; reason?: string }> {
  if (running) return { sent: 0, reason: 'already running' };
  running = true;
  try {
    const s = await getGreetingSettings();
    if (!s.enabled || !s.template) return { sent: 0, reason: 'switched off' };
    const all = await dueToday(s.skip_if_gave_days);
    // Gave in the last few days (say, on a caller's follow-up): no donation link on top of that. Recorded, so the
    // check does not ask again, and shown on the greeting tab with the reason.
    const gave = all.filter((d) => d.gave_at);
    if (gave.length) {
      await pool.query(
        `INSERT INTO birthday_greetings (person_id, year, sent_on, skipped)
         SELECT x.id, extract(year FROM ${TODAY})::int, ${TODAY}, x.why
           FROM unnest($1::uuid[], $2::text[]) AS x(id, why)
         ON CONFLICT DO NOTHING`,
        [gave.map((d) => d.id), gave.map((d) => `Gave ₹${Number(d.gave_amount).toLocaleString('en-IN')} recently`)]
      );
    }
    const due = all.filter((d) => !d.gave_at);
    if (!due.length) return { sent: 0 };

    const claimed = (await pool.query(
      `INSERT INTO birthday_greetings (person_id, year, sent_on)
       SELECT x, extract(year FROM ${TODAY})::int, ${TODAY} FROM unnest($1::uuid[]) AS x
       ON CONFLICT DO NOTHING RETURNING person_id`,
      [due.map((d) => d.id)]
    )).rows.map((r) => r.person_id as string);
    if (!claimed.length) return { sent: 0 };

    const mine = due.filter((d) => claimed.includes(d.id));
    try {
      const sendId = await send(mine.map((d) => ({ phone: d.phone, name: d.name, params: [greetingName(d.name)] })), s);
      if (sendId) await pool.query(`UPDATE birthday_greetings SET send_id = $2 WHERE person_id = ANY($1::uuid[]) AND sent_on = ${TODAY}`, [claimed, sendId]);
      return { sent: mine.length };
    } catch (e) {
      // Everyone left out (none can be messaged) is an answer, not a failure: they stay marked. Anything else is
      // undone so the next check tries again.
      if (!(e instanceof BulkError && /None of the numbers/.test(e.message))) {
        await pool.query(`DELETE FROM birthday_greetings WHERE person_id = ANY($1::uuid[]) AND year = extract(year FROM ${TODAY})::int`, [claimed]);
        throw e;
      }
      return { sent: 0, reason: 'none can be messaged' };
    }
  } finally {
    running = false;
  }
}

/** Today's greetings with how each one went. */
export async function todaysGreetings() {
  return (await pool.query(
    `SELECT p.id AS person_id, p.name, p.phone, CASE WHEN g.skipped IS NOT NULL THEN 'skipped' ELSE COALESCE(r.status, 'pending') END AS status,
            COALESCE(g.skipped, r.error) AS error
       FROM birthday_greetings g
       JOIN people p ON p.id = g.person_id
       LEFT JOIN wa_bulk_recipients r ON r.send_id = g.send_id AND right(r.phone, 10) = right(p.phone, 10)
      WHERE g.sent_on = ${TODAY}
      ORDER BY p.name`
  )).rows;
}

/** One message to a phone, to see the greeting before turning it on. */
export async function sendTestGreeting(phone: string): Promise<string | null> {
  const s = await getGreetingSettings();
  if (!s.template) throw new BulkError('Choose the template first.');
  return sendForReal([{ phone, name: 'Test', params: ['Test'] }], s);
}
