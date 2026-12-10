// Events Omni POSTs to DRM (see the /omni webhook in routes/waChat.ts).

import { createHmac, timingSafeEqual } from 'crypto';
import pool from '../db/pool';
import { ingestWebhook, applyStatus, recordSentElsewhere } from './whatsappChat';

/** X-Omnio-Signature: t=<ts>,v1=<hex>. hex(HMAC_SHA256(secret, t + "." + rawBody)), and t within 5 minutes. */
export function omniSignatureOk(header: string, raw: Buffer, secret: string, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(',').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  const v1 = String(parts.v1 ?? '');
  if (!t || !v1 || Math.abs(now / 1000 - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  const a = Buffer.from(want);
  const b = Buffer.from(v1);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * One event from Omni. The WhatsApp ones carry Meta's own webhook body in data.raw (the same shape Flaxxa forwarded), so
 * DRM's existing ingest takes a reply or a tick as is:
 *   omnio.message.inbound   a donor wrote: data.raw = Meta body with messages[]
 *   omnio.whatsapp.event    Meta statuses (sent/delivered/read/failed): data.raw = Meta body with statuses[]
 *   omnio.message.delivered | read | failed   Omni's own tick, with the wamid in data.whatsapp.id
 * A message id is stored once and a tick never goes backwards, so the same fact arriving twice is harmless.
 */
export async function ingestOmni(body: unknown, rawText: string): Promise<{ messages: number; statuses: number }> {
  // The last 50 events are kept for diagnosis (Omni's own "Webhook deliveries" page shows the rest).
  await pool.query(`INSERT INTO wa_omni_events (body) VALUES ($1)`, [rawText.slice(0, 20000)]);
  await pool.query(`DELETE FROM wa_omni_events WHERE id NOT IN (SELECT id FROM wa_omni_events ORDER BY id DESC LIMIT 50)`);
  const ev = body as { event?: string; data?: { content?: { to?: string; body?: string }; raw?: unknown; whatsapp?: { id?: string; status?: string; timestamp?: string }; failure_reason?: string | null; failure_code?: string | null } };
  const name = String(ev?.event ?? '');
  const d = ev?.data;
  if ((name === 'omnio.message.inbound' || name === 'omnio.whatsapp.event') && d?.raw) return ingestWebhook(d.raw);
  const m = name.match(/^omnio\.message\.(delivered|read|failed)$/);
  if (m && d?.whatsapp?.id) {
    const at = d.whatsapp.timestamp ? new Date(Number(d.whatsapp.timestamp) * 1000) : new Date();
    const st = m[1] as 'delivered' | 'read' | 'failed';
    const err = st === 'failed' ? d.failure_reason || d.failure_code || undefined : undefined;
    // A message the number sent that DRM did not (the HKM site's receipts and reminders go out through the same Omni
    // number): Omni's event carries who it went to and what it said, so the chat keeps it like any other message.
    if ((await applyStatus({ wamid: d.whatsapp.id }, st, at, err)) === 'missing' && d.content?.to) {
      await recordSentElsewhere(d.content.to, null, { templateName: null, body: d.content.body ?? '', wamid: d.whatsapp.id, at });
      await applyStatus({ wamid: d.whatsapp.id }, st, at, err);
    }
    return { messages: 0, statuses: 1 };
  }
  return { messages: 0, statuses: 0 };
}
