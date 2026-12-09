// The Gupshup number in the WhatsApp chat.
//
// WHAT THIS IS
// The temple has two WhatsApp numbers. Flaxxa is the one callers and admins chat on from DRM. Gupshup is the one the
// HKM site sends receipts and reminders from, and the one DRM's own "WhatsApp thanks" go out on. Gupshup has ONE
// callback address and it belongs to the HKM site, so the site passes every Gupshup event on to DRM
// (POST /api/wa-chat-webhook/gupshup, same shared secret as the Flaxxa events). This file turns them into chat:
//
//   message        a donor wrote to the Gupshup number: a message in their chat, marked channel 'gupshup'. It opens
//                  the 24-hour window of THAT number (gupshup_last_inbound_at); the Flaxxa window is untouched.
//   message-event  a tick (sent / delivered / read / failed) for a message the number sent. If DRM knows the message
//                  (it sent it) the tick moves it. If DRM does not (the site sent a receipt or reminder), a short
//                  record is kept - the event carries no wording - so the chat shows that the donor was sent
//                  something, and whether it arrived.
//
// A record of something the site sent is a "campaign" message: a chat that holds nothing else stays out of the inbox
// (see wa_msg_clear_campaign_only), so thousands of receipts do not bury the chats that need an answer. The moment
// the donor writes back it joins the inbox.
//
// Gupshup's callback (version 2): { type: 'message' | 'message-event' | ..., payload: {...} }. Anything else
// (user-event, billing-event, template-event) is ignored. It always answers 200 for a body it could read: Gupshup
// retries a non-2xx, and a retry storm over an event nobody will act on helps no one.

import pool from '../db/pool';
import { publish } from './waEvents';
import { applyStatus, ensureConversation, isValidKey, persistInboundMedia, phoneKey, START_WORDS, STOP_WORDS } from './whatsappChat';

export const SITE_CAMPAIGN_ID = 'site-gupshup';
/** One campaign id per kind of site message, so each opens as its own campaign. */
export const siteCampaignId = (kind: string) => (kind === 'receipt' ? 'site-receipt' : kind === 'pending' ? 'site-pending' : SITE_CAMPAIGN_ID);
export const SITE_CAMPAIGN_NAME = 'HKM site (receipts, reminders)';
const SITE_BODY = 'A message from the HKM site (receipt or reminder). Its wording is not available here.';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});
const str = (v: unknown): string => (v == null ? '' : String(v));

interface Inbound { type: string; body: string; mediaUrl?: string; mime?: string; filename?: string; button?: boolean }

/** One inbound Gupshup message as plain text plus any attachment. Unknown types are kept, not dropped. */
export function parseGupshupInbound(p: Obj): Inbound {
  const kind = str(p.type).toLowerCase();
  const d = obj(p.payload);
  switch (kind) {
    case 'text':
      return { type: 'text', body: str(d.text) };
    case 'image':
    case 'video':
    case 'audio':
    case 'sticker':
      return { type: kind, body: str(d.caption), mediaUrl: str(d.url) || undefined, mime: str(d.contentType) || undefined };
    case 'file':
      return { type: 'document', body: str(d.caption), mediaUrl: str(d.url) || undefined, mime: str(d.contentType) || undefined, filename: str(d.name) || undefined };
    case 'location':
      return { type: 'location', body: `Location: ${str(d.latitude)}, ${str(d.longitude)}` };
    case 'contact':
      return { type: 'contacts', body: 'Shared a contact' };
    case 'button_reply':
    case 'list_reply':
    case 'quick_reply':
      return { type: 'text', body: str(d.title) || str(d.text) || str(d.reply), button: true };
    default:
      return { type: 'other', body: str(d.text) || `(${kind || 'unsupported'} message)` };
  }
}

const preview = (p: Inbound) =>
  (p.body || ({ image: 'Photo', video: 'Video', audio: 'Voice message', document: 'Document', sticker: 'Sticker' } as Record<string, string>)[p.type] || 'Message').replace(/\s+/g, ' ').slice(0, 140);

const STATUS: Record<string, 'sent' | 'delivered' | 'read' | 'failed'> = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed', enqueued: 'sent' };

/**
 * Keep in the chat a message the Gupshup number sent, once. Used for what the site sent (from its delivery events)
 * and for DRM's own sends. The same provider id is never stored twice: a record made from an early event is
 * completed by the send that follows it.
 */
export async function recordGupshupOutbound(m: {
  phone: string;
  providerMsgId: string;
  wamid?: string | null;
  body?: string | null;
  templateName?: string | null;
  campaignId?: string | null;
  campaignName?: string | null;
  sentBy?: string | null;
  status?: 'sent' | 'delivered' | 'read' | 'failed';
  error?: string | null;
  at?: Date;
}): Promise<{ id: string; created: boolean } | null> {
  const conv = await ensureConversation(m.phone);
  if (!conv || !m.providerMsgId) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`gupshup:${m.providerMsgId}`]);
    const have = (await client.query(`SELECT id FROM wa_messages WHERE channel = 'gupshup' AND provider_msg_id = $1 LIMIT 1`, [m.providerMsgId])).rows[0];
    if (have) {
      // Already seen (the event came first, or a repeat): fill in what the sender knows, never the other way round.
      if (m.body || m.templateName || m.campaignId !== undefined || m.sentBy) {
        await client.query(
          `UPDATE wa_messages SET body = COALESCE($2, body), template_name = COALESCE($3, template_name),
                                  sent_by = COALESCE($4, sent_by), campaign_id = $5, campaign_name = $6
            WHERE id = $1 AND (campaign_id LIKE 'site-%' OR campaign_id = $7 OR campaign_id IS NULL)`,
          [have.id, m.body ?? null, m.templateName ?? null, m.sentBy ?? null, m.campaignId ?? null, m.campaignName ?? null, SITE_CAMPAIGN_ID]
        );
      }
      await client.query('COMMIT');
      return { id: have.id as string, created: false };
    }
    const campaign = m.campaignId === undefined ? SITE_CAMPAIGN_ID : m.campaignId;
    if (campaign) {
      // A chat that holds nothing but campaign messages stays out of the inbox (set before the insert).
      await client.query(
        `UPDATE wa_conversations c SET campaign_only = TRUE
          WHERE c.id = $1 AND NOT c.campaign_only
            AND NOT EXISTS (SELECT 1 FROM wa_messages x WHERE x.conversation_id = c.id AND x.campaign_id IS NULL)`,
        [conv.id]
      );
    }
    const at = m.at ?? new Date();
    const body = (m.body ?? (campaign === SITE_CAMPAIGN_ID ? SITE_BODY : null)) || null;
    const ins = await client.query(
      `INSERT INTO wa_messages (conversation_id, direction, msg_type, body, template_name, status, error, sent_by, wamid, provider_msg_id,
                                created_at, status_at, channel, campaign_id, campaign_name)
       VALUES ($1, 'outbound', 'template', $2, $3, 'sent', NULL, $4, $5, $6, $7, $7, 'gupshup', $8, $9)
       ON CONFLICT (wamid) WHERE wamid IS NOT NULL DO NOTHING RETURNING id`,
      [conv.id, body, m.templateName ?? null, m.sentBy ?? null, m.wamid || null, m.providerMsgId, at, campaign, campaign ? (m.campaignName ?? SITE_CAMPAIGN_NAME) : null]
    );
    if (!ins.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query(
      `UPDATE wa_conversations SET last_message_at = $2, last_message_text = $3, last_message_dir = 'outbound', updated_at = NOW()
        WHERE id = $1 AND (last_message_at IS NULL OR last_message_at <= $2)`,
      [conv.id, at, (body ?? 'Message').slice(0, 140)]
    );
    await client.query('COMMIT');
    const id = ins.rows[0].id as string;
    if (m.status && m.status !== 'sent') await applyStatus({ id }, m.status, at, m.error ?? undefined);
    publish({ t: 'msg', c: conv.id });
    return { id, created: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** A tick for a message the Gupshup number sent. */
async function applyMessageEvent(ev: Obj): Promise<'tick' | 'recorded' | 'ignored'> {
  const id = str(ev.id);
  const gsId = str(ev.gsId);
  const st = STATUS[str(ev.type).toLowerCase()];
  if (!st || (!id && !gsId)) return 'ignored';
  const inner = obj(ev.payload);
  const waId = str(inner.whatsappMessageId) || null;
  const at = Number(inner.ts) > 0 ? new Date(Number(inner.ts) * (Number(inner.ts) > 1e12 ? 1 : 1000)) : new Date();
  const error = st === 'failed' ? `${str(inner.reason) || 'WhatsApp could not deliver this message'}${inner.code ? ` (${str(inner.code)})` : ''}` : undefined;
  const key = phoneKey(str(ev.destination));

  const found = (await pool.query(
    `SELECT id FROM wa_messages WHERE channel = 'gupshup' AND (provider_msg_id = ANY($1::text[]) OR ($2::text IS NOT NULL AND wamid = $2)) LIMIT 1`,
    [[id, gsId].filter(Boolean), waId]
  )).rows[0] as { id: string } | undefined;

  if (found) {
    // Remember WhatsApp's own id for the message, so a later report that carries only that id still finds it.
    if (waId) await pool.query(`UPDATE wa_messages SET wamid = $2 WHERE id = $1 AND wamid IS NULL AND NOT EXISTS (SELECT 1 FROM wa_messages x WHERE x.wamid = $2)`, [found.id, waId]);
    const r = await applyStatus({ id: found.id }, st, at, error);
    return r === 'changed' ? 'tick' : 'ignored';
  }
  if (!isValidKey(key)) return 'ignored';
  // Not one DRM sent: the site's receipt or reminder. Keep a record of it, with this tick.
  const made = await recordGupshupOutbound({ phone: key, providerMsgId: id || gsId, wamid: waId, status: st, error, at });
  return made?.created ? 'recorded' : 'ignored';
}

/** A donor's message to the Gupshup number. */
async function ingestMessage(ev: Obj): Promise<boolean> {
  const p = obj(ev.payload);
  const sender = obj(p.sender);
  const from = str(sender.phone) || str(p.source);
  const msgId = str(p.id);
  if (!from || !msgId) return false;
  const conv = await ensureConversation(phoneKey(from), str(sender.name) || null);
  if (!conv) return false;
  const parsed = parseGupshupInbound(p);
  const at = Number(ev.timestamp) > 0 ? new Date(Number(ev.timestamp)) : new Date();
  const ins = await pool.query(
    `INSERT INTO wa_messages (conversation_id, direction, msg_type, body, media_src_url, media_mime, media_name, wamid, status, created_at, reply_kind, channel)
     VALUES ($1, 'inbound', $2, $3, $4, $5, $6, $7, 'received', $8, $9, 'gupshup')
     ON CONFLICT (wamid) WHERE wamid IS NOT NULL DO NOTHING RETURNING id`,
    [conv.id, parsed.type, parsed.body || null, parsed.mediaUrl || null, parsed.mime || null, parsed.filename || null, msgId, at, parsed.button ? 'button' : null]
  );
  if (!ins.rowCount) return false; // delivered before
  const word = parsed.type === 'text' ? parsed.body.trim().toLowerCase() : '';
  const optOut = STOP_WORDS.has(word) ? true : START_WORDS.has(word) ? false : null;
  await pool.query(
    `UPDATE wa_conversations SET
       last_message_at = GREATEST(COALESCE(last_message_at, $2), $2),
       last_message_text = CASE WHEN last_message_at IS NULL OR $2 >= last_message_at THEN $3 ELSE last_message_text END,
       last_message_dir = CASE WHEN last_message_at IS NULL OR $2 >= last_message_at THEN 'inbound' ELSE last_message_dir END,
       gupshup_last_inbound_at = GREATEST(COALESCE(gupshup_last_inbound_at, $2), $2),
       unread_count = unread_count + 1,
       opted_out = COALESCE($4, opted_out),
       updated_at = NOW()
     WHERE id = $1`,
    [conv.id, at, preview(parsed), optOut]
  );
  // A reply proves the donor has the earlier messages from this number in front of them.
  await pool.query(
    `UPDATE wa_messages SET status = 'read', status_at = $2
      WHERE conversation_id = $1 AND direction = 'outbound' AND channel = 'gupshup' AND status IN ('sent', 'delivered')
        AND created_at <= $2 AND created_at >= $2::timestamptz - INTERVAL '30 days'`,
    [conv.id, at]
  );
  publish({ t: 'msg', c: conv.id });
  if (parsed.mediaUrl) void persistInboundMedia(ins.rows[0].id as string).then(() => publish({ t: 'status', c: conv.id }));
  return true;
}

/** Everything Gupshup sent in one callback. */
export async function ingestGupshup(body: unknown): Promise<{ messages: number; statuses: number; recorded: number }> {
  const out = { messages: 0, statuses: 0, recorded: 0 };
  const events = Array.isArray(body) ? body : [body];
  for (const raw of events) {
    const ev = obj(raw);
    try {
      const type = str(ev.type).toLowerCase();
      if (type === 'message') {
        if (await ingestMessage(ev)) out.messages++;
      } else if (type === 'message-event') {
        const r = await applyMessageEvent(obj(ev.payload));
        if (r === 'tick') out.statuses++;
        else if (r === 'recorded') out.recorded++;
      }
    } catch (e) {
      console.error('gupshup ingest failed:', (e as Error).message);
    }
  }
  return out;
}
