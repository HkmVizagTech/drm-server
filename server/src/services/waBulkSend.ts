// Bulk WhatsApp sends made from DRM: one approved template, a list of numbers, and the template's picture.
//
// WHY IN DRM
// Campaigns used to go out only from the WhatsApp CRM, which passes its sends to DRM. Sending from DRM itself means
// the office picks the template, uploads the list (the same .xlsx / .csv files the rest of DRM takes), tries it on
// their own phones first and then sends - and every message lands as an ordinary campaign message (campaign_id
// 'drm-...'), so WhatsApp campaigns shows the send with its ticks, failures and Yes / No answers like any other.
//
// HOW IT SENDS
// The list is kept in wa_bulk_recipients, so a send survives a restart or a deploy: whatever is still 'pending'
// is sent when the server comes back (resumeBulkSends). Many messages are in flight at once (WA_BULK_CONCURRENCY, 25 unless set, up to 150),
// and the header picture goes as a public link when storage has one, so nothing is uploaded per message.
// Numbers that asked to stop WhatsApp messages, or are marked do-not-call, are left off when the list is made.
// When the last 25 messages all fail, the send pauses itself with the reason - a template Meta paused or a
// spending limit would otherwise burn through the whole list.

import { randomUUID } from 'crypto';
import pool from '../db/pool';
import * as storage from './storage';
import {
  chatTemplates,
  isValidKey,
  loadMedia,
  MAX_MEDIA_BYTES,
  phoneKey,
  providerFor,
  recordCampaignSends,
  recordSentElsewhere,
  saveMedia,
  toWaNumber,
  type CampaignSend,
} from './whatsappChat';

export const BULK_MAX = 20000;
const BATCH = 200;
const CAMPAIGN_CHUNK = 400;
const STOP_AFTER_FAILS = 25;
const concurrency = () => Math.min(150, Math.max(1, Number(process.env.WA_BULK_CONCURRENCY) || 25));

export interface BulkRecipientInput { phone: string; name?: string | null; params?: string[] }
export interface BulkFile { bytes: Buffer; mime: string; filename: string }

export interface BulkSummary {
  id: string;
  campaign_id: string;
  name: string;
  template_name: string;
  language: string;
  template_body: string | null;
  header_kind: string | null;
  has_media: boolean;
  status: 'ready' | 'scheduled' | 'sending' | 'paused' | 'done' | 'cancelled';
  /** When a scheduled send goes out by itself. */
  scheduled_at: string | null;
  /** Nothing goes out after this time. */
  ends_at: string | null;
  note: string | null;
  created_at: string;
  created_by_name: string | null;
  started_at: string | null;
  finished_at: string | null;
  total: number;
  pending: number;
  sent: number;
  failed: number;
}

/** The template's wording with its {{n}} filled in, as kept in each donor's chat. */
export function fillBody(body: string | null, params: string[]): string {
  return String(body ?? '').replace(/\{\{(\d+)\}\}/g, (m, n) => params[Number(n) - 1] ?? m);
}

const SUMMARY = `
  SELECT s.id, s.campaign_id, s.name, s.template_name, s.language, s.template_body, s.header_kind,
         (s.media_key IS NOT NULL) AS has_media, s.status, s.scheduled_at, s.ends_at, s.note, s.created_at, u.name AS created_by_name,
         s.started_at, s.finished_at,
         COUNT(r.id)::int AS total,
         COUNT(r.id) FILTER (WHERE r.status = 'pending')::int AS pending,
         COUNT(r.id) FILTER (WHERE r.status = 'sent')::int AS sent,
         COUNT(r.id) FILTER (WHERE r.status = 'failed')::int AS failed
    FROM wa_bulk_sends s
    LEFT JOIN wa_bulk_recipients r ON r.send_id = s.id
    LEFT JOIN users u ON u.id = s.created_by`;

export async function listBulkSends(): Promise<BulkSummary[]> {
  return (await pool.query(`${SUMMARY} GROUP BY s.id, u.name ORDER BY s.created_at DESC LIMIT 50`)).rows;
}

export async function getBulkSend(id: string): Promise<(BulkSummary & { errors: { error: string; n: number }[] }) | null> {
  const r = (await pool.query(`${SUMMARY} WHERE s.id = $1 GROUP BY s.id, u.name`, [id])).rows[0];
  if (!r) return null;
  const errors = (await pool.query(
    `SELECT COALESCE(error, 'Not sent') AS error, COUNT(*)::int AS n FROM wa_bulk_recipients
      WHERE send_id = $1 AND status = 'failed' GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
    [id]
  )).rows;
  return { ...r, errors };
}

export class BulkError extends Error {
  status = 400;
}

/**
 * Make a send from a list: checks the template, cleans the numbers and leaves out the ones that must not get it.
 * Nothing is sent until startBulkSend.
 */
export async function createBulkSend(
  input: { name: string; template: string; language?: string; recipients: BulkRecipientInput[]; file?: BulkFile | null },
  userId: string | null
): Promise<{ id: string; total: number; left_out: { invalid: number; duplicate: number; opted_out: number; do_not_call: number } }> {
  const name = String(input.name ?? '').trim().slice(0, 200);
  if (!name) throw new BulkError('Give the send a name - it is how it shows on WhatsApp campaigns.');
  const tpl = (await chatTemplates(true)).find((t) => t.name === input.template && (!input.language || t.language === input.language));
  if (!tpl) throw new BulkError('That template is not approved on WhatsApp (or not synced to Flaxxa yet).');
  if (tpl.header && !input.file) throw new BulkError(`This template needs a ${tpl.header.toLowerCase()} at the top. Attach it.`);
  if (input.file && input.file.bytes.length > MAX_MEDIA_BYTES) throw new BulkError('That file is too large.');
  if (!Array.isArray(input.recipients) || !input.recipients.length) throw new BulkError('The list has no numbers.');
  if (input.recipients.length > BULK_MAX) throw new BulkError(`Send to ${BULK_MAX.toLocaleString('en-IN')} numbers or fewer at a time.`);

  const left = { invalid: 0, duplicate: 0, opted_out: 0, do_not_call: 0 };
  const byKey = new Map<string, { name: string | null; params: string[] }>();
  for (const r of input.recipients) {
    const key = phoneKey(r.phone);
    if (!isValidKey(key)) { left.invalid++; continue; }
    if (byKey.has(key)) { left.duplicate++; continue; }
    const params = (Array.isArray(r.params) ? r.params : []).slice(0, tpl.paramCount).map((p) => String(p ?? '').trim().slice(0, 500));
    if (params.length < tpl.paramCount || params.some((p) => !p)) { left.invalid++; continue; }
    byKey.set(key, { name: r.name ? String(r.name).trim().slice(0, 200) || null : null, params });
  }
  const keys = [...byKey.keys()];
  if (keys.length) {
    const blocked = await pool.query(
      `SELECT k AS phone,
              EXISTS (SELECT 1 FROM wa_conversations c WHERE c.phone = k AND c.opted_out) AS opted_out,
              EXISTS (SELECT 1 FROM leads l WHERE l.phone = right(k, 10) AND l.status = 'dnc') AS dnc
         FROM unnest($1::text[]) AS k`,
      [keys]
    );
    for (const b of blocked.rows) {
      if (b.opted_out) { left.opted_out++; byKey.delete(b.phone); }
      else if (b.dnc) { left.do_not_call++; byKey.delete(b.phone); }
    }
  }
  if (!byKey.size) throw new BulkError('None of the numbers can be sent to.');

  const mediaKey = input.file ? await saveMedia(input.file.bytes, input.file.mime, input.file.filename) : null;
  if (input.file && !mediaKey) throw new BulkError('Could not keep the picture. Try again.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const campaignId = `drm-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const s = await client.query(
      `INSERT INTO wa_bulk_sends (campaign_id, name, template_name, language, template_body, header_kind, media_key, media_mime, media_filename, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [campaignId, name, tpl.name, tpl.language, tpl.body, tpl.header, mediaKey, input.file?.mime ?? null, input.file?.filename?.slice(0, 200) ?? null, userId]
    );
    const id = s.rows[0].id as string;
    const all = [...byKey.entries()];
    for (let i = 0; i < all.length; i += 2000) {
      const part = all.slice(i, i + 2000);
      await client.query(
        `INSERT INTO wa_bulk_recipients (send_id, phone, name, params)
         SELECT $1, x.phone, x.name, x.params::jsonb FROM unnest($2::text[], $3::text[], $4::text[]) AS x(phone, name, params)
         ON CONFLICT DO NOTHING`,
        [id, part.map(([k]) => k), part.map(([, v]) => v.name), part.map(([, v]) => JSON.stringify(v.params))]
      );
    }
    await client.query('COMMIT');
    return { id, total: byKey.size, left_out: left };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

interface SendRow {
  id: string;
  campaign_id: string;
  name: string;
  template_name: string;
  language: string;
  template_body: string | null;
  media_key: string | null;
  media_mime: string | null;
  media_filename: string | null;
  status: string;
}

async function loadSend(id: string): Promise<SendRow | null> {
  return (await pool.query(`SELECT * FROM wa_bulk_sends WHERE id = $1`, [id])).rows[0] ?? null;
}

async function mediaOf(s: SendRow): Promise<BulkFile | null> {
  if (!s.media_key) return null;
  const bytes = await loadMedia(s.media_key);
  if (!bytes) throw new BulkError('The picture for this send could not be read.');
  return { bytes, mime: s.media_mime ?? 'image/jpeg', filename: s.media_filename ?? 'header.jpg' };
}

/** The header file's public link, when storage gives one: WhatsApp then fetches it once and nothing is uploaded
 *  per message (several times faster than sending the file with every message). */
function headerLink(s: SendRow): { kind: 'image' | 'video' | 'document'; link: string; filename?: string } | null {
  if (!s.media_key || s.media_key.startsWith('db:')) return null;
  const link = storage.publicUrl(s.media_key);
  if (!link) return null;
  const mime = s.media_mime ?? '';
  const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'document';
  return { kind, link, filename: s.media_filename ?? undefined };
}

async function sendOne(s: SendRow, file: BulkFile | null, phoneKeyValue: string, params: string[]) {
  const p = providerFor();
  if (!p.configured()) return { ok: false as const, detail: 'WhatsApp is not set up (OMNIO_API_KEY).' };
  const link = file ? headerLink(s) : null;
  const r = link
    ? await p.sendTemplateWithLink(toWaNumber(phoneKeyValue), s.template_name, s.language, params, link)
    : file
      ? await p.sendTemplateWithMedia(toWaNumber(phoneKeyValue), s.template_name, s.language, params, file)
      : await p.sendTemplate(toWaNumber(phoneKeyValue), s.template_name, s.language, params);
  return r.ok ? { ok: true as const, wamid: r.wamid ?? null } : { ok: false as const, detail: r.detail };
}

/** Try the send on a few numbers (the office's own phones) before the whole list. Kept in those chats. */
export async function testBulkSend(id: string, phones: string[], userId: string | null): Promise<{ phone: string; ok: boolean; error?: string }[]> {
  const s = await loadSend(id);
  if (!s) throw new BulkError('No such send.');
  const sample = (await pool.query(`SELECT params FROM wa_bulk_recipients WHERE send_id = $1 ORDER BY id LIMIT 1`, [id])).rows[0];
  const params: string[] = sample?.params ?? [];
  const file = await mediaOf(s);
  const out: { phone: string; ok: boolean; error?: string }[] = [];
  for (const raw of phones.slice(0, 5)) {
    const key = phoneKey(raw);
    if (!isValidKey(key)) { out.push({ phone: raw, ok: false, error: 'Not a mobile number' }); continue; }
    const r = await sendOne(s, file, key, params);
    await recordSentElsewhere(key, userId, {
      templateName: s.template_name,
      body: fillBody(s.template_body, params),
      image: file && s.media_mime?.startsWith('image/') ? file : undefined,
      wamid: r.ok ? r.wamid : null,
      error: r.ok ? undefined : r.detail,
    });
    out.push(r.ok ? { phone: key, ok: true } : { phone: key, ok: false, error: r.detail });
  }
  return out;
}

const running = new Set<string>();

export async function startBulkSend(id: string): Promise<boolean> {
  const r = await pool.query(
    `UPDATE wa_bulk_sends SET status = 'sending', note = NULL, started_at = COALESCE(started_at, NOW())
      WHERE id = $1 AND status IN ('ready', 'paused') AND (ends_at IS NULL OR ends_at > NOW()) RETURNING id`,
    [id]
  );
  if (!r.rowCount) return false;
  void runBulkSend(id);
  return true;
}

/** Set (or clear, with null) the time after which nothing more goes out. Must be in the future. */
export async function setBulkEnd(id: string, at: Date | null): Promise<boolean> {
  if (at && (isNaN(at.getTime()) || at.getTime() <= Date.now())) throw new BulkError('Pick an end time that is still to come.');
  return !!(await pool.query(
    `UPDATE wa_bulk_sends SET ends_at = $2 WHERE id = $1 AND status IN ('ready', 'scheduled', 'sending', 'paused') RETURNING id`,
    [id, at]
  )).rowCount;
}

/** Close every send whose end time has passed: what is still pending is not sent, ever. */
export async function closeEndedSends(): Promise<void> {
  const r = await pool.query(
    `UPDATE wa_bulk_sends s SET status = 'done', finished_at = NOW(),
            note = 'Stopped at the end time you set (' || to_char(s.ends_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon HH12:MI AM') || '). '
                   || (SELECT COUNT(*) FROM wa_bulk_recipients r WHERE r.send_id = s.id AND r.status = 'pending') || ' people were not sent to.'
      WHERE s.status IN ('ready', 'scheduled', 'sending', 'paused') AND s.ends_at IS NOT NULL AND s.ends_at <= NOW() RETURNING s.id`
  );
  if (r.rowCount) console.log(`[wa-bulk] ${r.rowCount} send(s) closed at their end time`);
}

/** Set a ready send to go out by itself at `at`. It must be in the future, and within 30 days. */
export async function scheduleBulkSend(id: string, at: Date): Promise<boolean> {
  if (Number.isNaN(at.getTime())) throw new BulkError('That date and time is not valid.');
  if (at.getTime() < Date.now() + 30_000) throw new BulkError('Pick a time in the future.');
  if (at.getTime() > Date.now() + 30 * 86_400_000) throw new BulkError('Schedule within the next 30 days.');
  return !!(await pool.query(
    `UPDATE wa_bulk_sends SET status = 'scheduled', scheduled_at = $2, note = NULL
      WHERE id = $1 AND status IN ('ready', 'scheduled') RETURNING id`,
    [id, at]
  )).rowCount;
}

/** Take a scheduled send back to ready (to change the time, or send it by hand). */
export async function unscheduleBulkSend(id: string): Promise<boolean> {
  return !!(await pool.query(
    `UPDATE wa_bulk_sends SET status = 'ready', scheduled_at = NULL WHERE id = $1 AND status = 'scheduled' RETURNING id`,
    [id]
  )).rowCount;
}

/** A scheduled send that is later than this when the server finds it (the server was down) is held, not sent: a
 *  6 a.m. message arriving at 3 p.m. is not what was asked for. */
const LATE_MS = 2 * 3_600_000;

/** Start every scheduled send that is due. Safe to run from several servers: the UPDATE hands each send to one. */
export async function runDueSchedules(): Promise<void> {
  await closeEndedSends();
  const held = await pool.query(
    `UPDATE wa_bulk_sends SET status = 'ready', note = 'It was scheduled for ' || to_char(scheduled_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon HH12:MI AM') || ' but the server was not running then, so it was not sent. Send it now, or schedule a new time.', scheduled_at = NULL
      WHERE status = 'scheduled' AND scheduled_at < NOW() - ($1 || ' milliseconds')::interval RETURNING id`,
    [String(LATE_MS)]
  );
  if (held.rowCount) console.warn(`[wa-bulk] held ${held.rowCount} late scheduled send(s)`);
  const due = await pool.query(
    `UPDATE wa_bulk_sends SET status = 'sending', note = NULL, started_at = COALESCE(started_at, NOW())
      WHERE status = 'scheduled' AND scheduled_at <= NOW() RETURNING id`
  );
  for (const x of due.rows) {
    console.log(`[wa-bulk] scheduled send ${x.id} starting`);
    void runBulkSend(x.id);
  }
}

let scheduleTimer: NodeJS.Timeout | null = null;
/** Check for due scheduled sends every 15 seconds. */
export function scheduleBulkSends(): void {
  if (scheduleTimer) return;
  const tick = () => runDueSchedules().catch((e) => console.error('[wa-bulk] schedule check failed:', (e as Error).message));
  scheduleTimer = setInterval(tick, 15_000);
  scheduleTimer.unref?.();
  tick();
}

export async function pauseBulkSend(id: string): Promise<boolean> {
  return !!(await pool.query(`UPDATE wa_bulk_sends SET status = 'paused' WHERE id = $1 AND status = 'sending'`, [id])).rowCount;
}

export async function cancelBulkSend(id: string): Promise<boolean> {
  return !!(await pool.query(
    `UPDATE wa_bulk_sends SET status = 'cancelled', finished_at = NOW() WHERE id = $1 AND status IN ('ready', 'scheduled', 'sending', 'paused')`,
    [id]
  )).rowCount;
}

/** Carry on with every send that was going when the server stopped. */
export async function resumeBulkSends(): Promise<void> {
  const r = await pool.query(`SELECT id FROM wa_bulk_sends WHERE status = 'sending'`);
  for (const x of r.rows) void runBulkSend(x.id);
  if (r.rowCount) console.log(`[wa-bulk] resumed ${r.rowCount} send(s)`);
}

async function runBulkSend(id: string): Promise<void> {
  if (running.has(id)) return;
  running.add(id);
  // A steady pool of senders, each taking the next number the moment its last one is answered - no waiting for
  // the slowest message of a batch. Flaxxa answers each message in about 2 seconds, so the speed is how many are
  // in flight at once (WA_BULK_CONCURRENCY).
  type Row = { id: string; phone: string; name: string | null; params: string[] };
  let failsInRow = 0;
  let lastError = '';
  let stop = false;
  const buffer: Row[] = [];
  const inFlight = new Set<string>();
  let refilling: Promise<void> | null = null;
  const sent: CampaignSend[] = [];
  let flushing: Promise<void> = Promise.resolve();
  try {
    const s = await loadSend(id);
    if (!s) return;
    const file = await mediaOf(s);
    const campaign = { id: s.campaign_id, name: s.name, template: s.template_name, media: s.media_key ? { key: s.media_key, mime: s.media_mime ?? 'image/jpeg' } : null };
    // Keep what went out in the donors' chats, a few hundred at a time.
    const flush = (all = false) => {
      if (!sent.length || (!all && sent.length < 100)) return flushing;
      const part = sent.splice(0, sent.length);
      flushing = flushing.then(async () => {
        for (let i = 0; i < part.length; i += CAMPAIGN_CHUNK) {
          await recordCampaignSends(campaign, part.slice(i, i + CAMPAIGN_CHUNK)).catch((e) => console.error('[wa-bulk] could not keep sends in chats:', (e as Error).message));
        }
      });
      return flushing;
    };
    const refill = async () => {
      const cur = (await pool.query(`SELECT status, (ends_at IS NOT NULL AND ends_at <= NOW()) AS ended FROM wa_bulk_sends WHERE id = $1`, [id])).rows[0];
      if (cur?.status !== 'sending' || cur?.ended) { stop = true; return; }
      const rows = (await pool.query(
        `SELECT id, phone, name, params FROM wa_bulk_recipients
          WHERE send_id = $1 AND status = 'pending' AND NOT (id::text = ANY($2::text[]))
          ORDER BY id LIMIT ${BATCH}`,
        [id, [...inFlight]]
      )).rows as Row[];
      buffer.push(...rows);
    };
    const next = async (): Promise<Row | null> => {
      while (!stop) {
        const row = buffer.shift();
        if (row) { inFlight.add(String(row.id)); return row; }
        if (!refilling) refilling = refill().finally(() => { refilling = null; });
        await refilling;
        if (!buffer.length) return null;
      }
      return null;
    };
    await Promise.all(Array.from({ length: concurrency() }, async () => {
      for (let row = await next(); row; row = await next()) {
        let r: Awaited<ReturnType<typeof sendOne>>;
        try {
          r = await sendOne(s, file, row.phone, row.params);
        } catch (e) {
          r = { ok: false, detail: (e as Error).message.slice(0, 200) };
        }
        if (r.ok) {
          failsInRow = 0;
          await pool.query(`UPDATE wa_bulk_recipients SET status = 'sent', wamid = $2, sent_at = NOW(), error = NULL WHERE id = $1`, [row.id, r.wamid]);
          sent.push({ phone: row.phone, name: row.name, wamid: r.wamid, sentAt: new Date(), body: fillBody(s.template_body, row.params), status: 'sent' });
          void flush();
        } else {
          failsInRow++;
          lastError = r.detail;
          await pool.query(`UPDATE wa_bulk_recipients SET status = 'failed', error = $2, sent_at = NOW() WHERE id = $1`, [row.id, String(r.detail ?? '').slice(0, 300)]);
          if (failsInRow >= STOP_AFTER_FAILS) stop = true;
        }
        inFlight.delete(String(row.id));
      }
    }));
    await flush(true);
    if (failsInRow >= STOP_AFTER_FAILS) {
      await pool.query(
        `UPDATE wa_bulk_sends SET status = 'paused', note = $2 WHERE id = $1 AND status = 'sending'`,
        [id, `Paused by itself: the last ${failsInRow} messages all failed (${lastError || 'no reason given'}). Fix that, then press Resume.`]
      );
      return;
    }
    await closeEndedSends();
    const left = (await pool.query(`SELECT COUNT(*)::int AS n FROM wa_bulk_recipients WHERE send_id = $1 AND status = 'pending'`, [id])).rows[0].n;
    if (!left) await pool.query(`UPDATE wa_bulk_sends SET status = 'done', finished_at = NOW() WHERE id = $1 AND status = 'sending'`, [id]);
  } catch (e) {
    console.error('[wa-bulk] send stopped:', (e as Error).message);
    await flushing.catch(() => undefined);
    await pool.query(`UPDATE wa_bulk_sends SET status = 'paused', note = $2 WHERE id = $1 AND status = 'sending'`, [id, `Paused by itself: ${(e as Error).message.slice(0, 200)}`]).catch(() => undefined);
  } finally {
    running.delete(id);
  }
}

/** Numbers that failed, for the office to look at or try another way. */
export async function failedCsv(id: string): Promise<string> {
  const r = await pool.query(`SELECT phone, name, error, sent_at FROM wa_bulk_recipients WHERE send_id = $1 AND status = 'failed' ORDER BY id`, [id]);
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return ['Phone,Name,Reason,When', ...r.rows.map((x) => [x.phone, x.name, x.error, x.sent_at ? new Date(x.sent_at).toISOString() : ''].map(q).join(','))].join('\n');
}
