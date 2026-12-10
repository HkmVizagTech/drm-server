// WhatsApp chat API: callers and admins talk to donors.
//
// Everyone who can open this can see every conversation - a caller messages any donor in DRM, and anyone
// who writes to the WhatsApp number appears here too. What is guarded is what could embarrass the
// temple: nothing is sent to a donor who wrote STOP, nothing free-form after the 24-hour window, no
// file WhatsApp would refuse, and nothing twice.

import { Router, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { deleteObject } from '../services/storage';
import { addClient, publish } from '../services/waEvents';
import {
  campaignCsv, campaignPeople, campaignSummary, CAMPAIGN_ID_RE, checkIn, cleanupNumbers, gateCounts, gateList, linkCsv,
  linkDonations, listCampaigns, setTag, tagSuggestions, TABS, undoCheckIn, type Tab,
} from '../services/waCampaigns';
import { omniSignatureOk, ingestOmni } from '../services/omniInbound';
import { useOmni } from '../services/omni';
import { searchContacts, syncContacts, syncStatus } from '../services/whatsappContacts';
import { importHistory, importStatus } from '../services/waHistoryImport';
import { buildDonorProfile, findDonorPerson } from '../services/donorProfile';
import {
  Conversation,
  chatTemplates,
  ensureConversation,
  gupshupConfigured,
  ingestWebhook,
  recordCampaignSends,
  CAMPAIGN_BATCH_MAX,
  loadMedia,
  persistInboundMedia,
  inboundVerdict,
  phoneKey,
  isValidKey,
  providerFor,
  reconcilePending,
  sendOutbound,
  windowEndsAt,
  windowOpen,
  MAX_MEDIA_BYTES,
} from '../services/whatsappChat';
import { ingestGupshup, recordGupshupOutbound, SITE_CAMPAIGN_NAME, siteCampaignId } from '../services/gupshupChat';

const router = Router();
router.use(authenticate, authorize('admin', 'caller'));

const idOk = (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

/** A conversation as the screen needs it: the window state and who it belongs to, never raw columns only. */
function shape(c: Conversation & { assigned_name?: string | null; person_name?: string | null }) {
  return {
    id: c.id,
    phone: c.phone,
    person_id: c.person_id,
    name: c.person_name || c.display_name || null,
    assigned_to: c.assigned_to,
    assigned_name: c.assigned_name ?? null,
    last_message_at: c.last_message_at,
    last_message_text: c.last_message_text,
    last_message_dir: c.last_message_dir,
    unread_count: c.unread_count,
    opted_out: c.opted_out,
    window_open: windowOpen(c),
    window_ends_at: windowEndsAt(c),
    // The Gupshup number has its own 24 hours: they start when the donor writes to THAT number.
    gupshup_window_open: windowOpen({ last_inbound_at: c.gupshup_last_inbound_at ?? null }),
    gupshup_window_ends_at: windowEndsAt({ last_inbound_at: c.gupshup_last_inbound_at ?? null }),
  };
}

async function getConv(id: string): Promise<(Conversation & { assigned_name: string | null; person_name: string | null }) | null> {
  if (!idOk(id)) return null;
  const r = await pool.query(
    `SELECT c.*, u.name AS assigned_name, p.name AS person_name
       FROM wa_conversations c
       LEFT JOIN users u ON u.id = c.assigned_to
       LEFT JOIN people p ON p.id = c.person_id
      WHERE c.id = $1`,
    [id]
  );
  return r.rows[0] ?? null;
}

// The live channel: one open connection per screen. See services/waEvents.ts.
router.get('/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n: connected\n\n');
  addClient(res);
});

// Find anyone to start a chat with: donors in DRM and every contact in the temple's WhatsApp.
router.get('/contacts', async (req, res) => {
  try {
    res.json({ contacts: await searchContacts(String(req.query.q ?? '')) });
  } catch (e) {
    console.error('waChat.contacts error:', (e as Error).message);
    res.status(500).json({ error: 'Could not search contacts.', contacts: [] });
  }
});
router.get('/contacts/sync', async (_req, res) => res.json(await syncStatus()));
// Copying all of Flaxxa's contacts takes a while; it runs in the background and reports its progress.
router.post('/contacts/sync', authorize('admin'), async (_req, res) => {
  if (!providerFor().configured()) return res.status(503).json({ error: 'WhatsApp is not set up on this server yet (OMNIO_API_KEY).' });
  // Omni has no contact list to copy; the contacts already saved stay, and anyone who messages is added by the chat itself.
  if (useOmni()) return res.status(409).json({ error: 'Contacts are no longer copied from Flaxxa. People appear here when they message or are messaged.' });
  const st = await syncStatus();
  if (st.status === 'running') return res.status(202).json({ started: false, running: true });
  void syncContacts();
  res.status(202).json({ started: true });
});

// Old chats from the WhatsApp CRM's database: how far the copy has got, and start it. Admin only. It runs in the
// background and can be run again; it only reads the CRM (services/waHistoryImport.ts).
router.get('/history/import', authorize('admin'), async (_req, res) => {
  res.json({ ...(await importStatus()), connected: Boolean(process.env.WA_CRM_MONGODB_URI) });
});
router.post('/history/import', authorize('admin'), async (_req, res) => {
  if (!process.env.WA_CRM_MONGODB_URI) return res.status(503).json({ error: 'The WhatsApp CRM database is not connected to this server yet (WA_CRM_MONGODB_URI).' });
  if ((await importStatus()).status === 'running') return res.status(202).json({ started: false, running: true });
  void importHistory();
  res.status(202).json({ started: true });
});

// What the screen needs to warn about before anyone types.
router.get('/status', (_req, res) => {
  res.json({
    configured: providerFor().configured(),
    provider: providerFor().name,
    max_media_mb: Math.floor(MAX_MEDIA_BYTES / 1048576),
    receiving: !!process.env.WA_CHAT_WEBHOOK_SECRET,
    // The second number. Text can be sent from it; pictures and templates only from Flaxxa.
    gupshup: { configured: gupshupConfigured() },
  });
});

// Has this number written to the temple in the last 24 hours (as far as DRM has seen)? The Seva wall asks
// before opening a chat, so a caller is told up front when only their own WhatsApp can send.
router.get('/window', async (req, res) => {
  const key = phoneKey(String(req.query.phone ?? ''));
  if (!isValidKey(key)) return res.status(400).json({ error: 'Enter a valid WhatsApp number.' });
  const c = (await pool.query(`SELECT last_inbound_at, opted_out FROM wa_conversations WHERE phone = $1`, [key])).rows[0];
  res.json({ replied: c ? windowOpen(c) : false, ends_at: c ? windowEndsAt(c) : null, opted_out: !!c?.opted_out });
});

router.get('/unread-count', async (_req, res) => {
  const r = await pool.query(`SELECT COALESCE(SUM(unread_count), 0)::int AS n, COUNT(*) FILTER (WHERE unread_count > 0)::int AS chats FROM wa_conversations`);
  res.json({ count: r.rows[0].n, chats: r.rows[0].chats });
});

router.get('/conversations', async (req, res) => {
  const q = String(req.query.q ?? '').trim().slice(0, 80);
  const filter = String(req.query.filter ?? 'all');
  const limit = Math.min(Math.max(Number(req.query.limit) || 40, 1), 100);
  const before = req.query.before ? new Date(String(req.query.before)) : null;
  const where: string[] = ['c.last_message_at IS NOT NULL'];
  const vals: unknown[] = [];
  if (q) {
    const digits = q.replace(/\D/g, '');
    vals.push(`%${q}%`);
    let cond = `(c.display_name ILIKE $${vals.length} OR p.name ILIKE $${vals.length}`;
    if (digits.length >= 3) { vals.push(`%${digits}%`); cond += ` OR c.phone LIKE $${vals.length}`; }
    where.push(`${cond})`);
  }
  // A chat that holds only campaign messages (nobody has answered) is kept out of the inbox so a campaign to
  // thousands does not bury the chats that need an answer. A search finds it, and so does the Campaign filter.
  if (filter === 'campaign') where.push('c.campaign_only');
  else if (!q) where.push('NOT c.campaign_only');
  const channel = String(req.query.channel ?? '');
  if (channel === 'flaxxa' || channel === 'gupshup') {
    vals.push(channel);
    where.push(`EXISTS (SELECT 1 FROM wa_messages cm WHERE cm.conversation_id = c.id AND cm.channel = $${vals.length})`);
  }
  if (filter === 'unread') where.push('c.unread_count > 0');
  else if (filter === 'mine') { vals.push(req.user!.userId); where.push(`c.assigned_to = $${vals.length}`); }
  else if (filter === 'unassigned') where.push('c.assigned_to IS NULL');
  if (before && !Number.isNaN(before.getTime())) { vals.push(before); where.push(`c.last_message_at < $${vals.length}`); }
  vals.push(limit + 1);
  const r = await pool.query(
    `SELECT c.*, u.name AS assigned_name, p.name AS person_name
       FROM wa_conversations c
       LEFT JOIN users u ON u.id = c.assigned_to
       LEFT JOIN people p ON p.id = c.person_id
      WHERE ${where.join(' AND ')}
      ORDER BY c.last_message_at DESC
      LIMIT $${vals.length}`,
    vals
  );
  const more = r.rows.length > limit;
  res.json({ conversations: r.rows.slice(0, limit).map(shape), more });
});

// Open (or start) the chat with a number or a donor.
router.post('/conversations', async (req, res) => {
  const personId = req.body?.person_id ? String(req.body.person_id) : null;
  if (personId && !idOk(personId)) return res.status(400).json({ error: 'That donor was not found.' });
  let phone = String(req.body?.phone ?? '');
  if (!phone && personId) {
    phone = (await pool.query(`SELECT phone FROM people WHERE id = $1`, [personId])).rows[0]?.phone ?? '';
  }
  const key = phoneKey(phone);
  if (!isValidKey(key)) return res.status(400).json({ error: 'Enter a valid WhatsApp number.' });
  const conv = await ensureConversation(key, null, personId);
  if (!conv) return res.status(400).json({ error: 'Enter a valid WhatsApp number.' });
  const full = await getConv(conv.id);
  res.json({ conversation: shape(full!) });
});

router.get('/conversations/:id', async (req, res) => {
  const c = await getConv(req.params.id);
  if (!c) return res.status(404).json({ error: 'Conversation not found' });
  res.json({ conversation: shape(c) });
});

/**
 * GET /conversations/:id/donor - who this is as a donor, for the profile that opens on the name:
 * the giving totals, year by year, what for, every gift, and their DRM lead. The donor is the one
 * the chat is linked to, or else the one with this mobile number; none means not a donor yet.
 */
router.get('/conversations/:id/donor', async (req, res) => {
  const c = await getConv(req.params.id);
  if (!c) return res.status(404).json({ error: 'Conversation not found' });
  try {
    res.json(await buildDonorProfile(await findDonorPerson(c.person_id, c.phone)));
  } catch (err) {
    console.error('waChat.donor error:', err);
    res.status(500).json({ error: 'Could not load this donor.' });
  }
});

router.get('/conversations/:id/messages', async (req, res) => {
  const c = await getConv(req.params.id);
  if (!c) return res.status(404).json({ error: 'Conversation not found' });
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const cols = `m.id, m.direction, m.msg_type, m.body, m.media_mime, m.media_name, m.media_size, m.template_name, m.status, m.error,
                m.created_at, m.delivered_at, m.read_at, m.campaign_name, m.channel, (m.media_key IS NOT NULL) AS has_media, m.media_blocked, (m.media_src_url IS NOT NULL) AS media_pending_src,
                u.name AS sent_by_name, wi.share_token AS wall_share_token`;
  const from = `FROM wa_messages m LEFT JOIN users u ON u.id = m.sent_by LEFT JOIN seva_wall_items wi ON wi.id = m.wall_item_id WHERE m.conversation_id = $1`;
  let rows;
  if (req.query.after) {
    // The live refresh: only what is new or has changed a tick since.
    const after = new Date(String(req.query.after));
    if (Number.isNaN(after.getTime())) return res.status(400).json({ error: 'Bad time' });
    rows = (await pool.query(
      `SELECT ${cols} ${from} AND (m.created_at > $2 OR m.status_at > $2) ORDER BY m.created_at ASC LIMIT 200`,
      [c.id, after]
    )).rows;
  } else if (req.query.before) {
    const before = new Date(String(req.query.before));
    if (Number.isNaN(before.getTime())) return res.status(400).json({ error: 'Bad time' });
    rows = (await pool.query(`SELECT ${cols} ${from} AND m.created_at < $2 ORDER BY m.created_at DESC LIMIT $3`, [c.id, before, limit + 1])).rows.reverse();
  } else {
    rows = (await pool.query(`SELECT ${cols} ${from} ORDER BY m.created_at DESC LIMIT $2`, [c.id, limit + 1])).rows.reverse();
  }
  const more = !req.query.after && rows.length > limit;
  if (more) rows = rows.slice(1);
  // A Seva wall brick's public picture page, for sending it from the caller's own WhatsApp when the
  // temple's number was refused (the old way: a link, since a wa.me message cannot carry a picture).
  const base = (process.env.PUBLIC_APP_URL ?? '').replace(/\/+$/, '') || `${String(req.get('x-forwarded-proto') ?? req.protocol).split(',')[0]}://${req.get('host')}`;
  rows = rows.map(({ wall_share_token, ...m }: Record<string, unknown>) => ({ ...m, wall_share_url: wall_share_token ? `${base}/b/${String(wall_share_token).trim()}` : null }));
  void reconcilePending(c.id).catch(() => undefined);
  res.json({ messages: rows, more, conversation: shape(c), server_time: new Date().toISOString() });
});

router.post('/conversations/:id/read', async (req, res) => {
  if (!idOk(req.params.id)) return res.status(404).json({ error: 'Conversation not found' });
  await pool.query(`UPDATE wa_conversations SET unread_count = 0 WHERE id = $1 AND unread_count > 0`, [req.params.id]);
  publish({ t: 'conv', c: req.params.id });
  res.json({ ok: true });
});

router.put('/conversations/:id/assign', async (req, res) => {
  const c = await getConv(req.params.id);
  if (!c) return res.status(404).json({ error: 'Conversation not found' });
  const want = req.body?.user_id ? String(req.body.user_id) : null;
  // A caller takes a chat or lets it go; handing it to someone else is the admin's call.
  if (req.user!.role !== 'admin' && want && want !== req.user!.userId) return res.status(403).json({ error: 'Only an admin can give a chat to someone else.' });
  if (req.user!.role !== 'admin' && !want && c.assigned_to && c.assigned_to !== req.user!.userId) return res.status(403).json({ error: 'This chat belongs to someone else.' });
  if (want) {
    if (!idOk(want)) return res.status(400).json({ error: 'Unknown team member.' });
    const u = await pool.query(`SELECT 1 FROM users WHERE id = $1 AND role IN ('admin', 'caller')`, [want]);
    if (!u.rowCount) return res.status(400).json({ error: 'Unknown team member.' });
  }
  await pool.query(`UPDATE wa_conversations SET assigned_to = $2, updated_at = NOW() WHERE id = $1`, [c.id, want]);
  publish({ t: 'conv', c: c.id });
  res.json({ conversation: shape((await getConv(c.id))!) });
});

router.get('/team', async (_req, res) => {
  const r = await pool.query(`SELECT id, name, role FROM users WHERE role IN ('admin', 'caller') AND COALESCE(is_active, TRUE) ORDER BY name`).catch(() =>
    pool.query(`SELECT id, name, role FROM users WHERE role IN ('admin', 'caller') ORDER BY name`)
  );
  res.json({ users: r.rows });
});

async function send(req: Request, res: Response, build: (c: Conversation) => Promise<Parameters<typeof sendOutbound>[2] | string>) {
  const c = await getConv(req.params.id as string);
  if (!c) return res.status(404).json({ error: 'Conversation not found' });
  const input = await build(c);
  if (typeof input === 'string') return res.status(400).json({ error: input, code: 'bad_request' });
  const out = await sendOutbound(c, req.user!.userId, input);
  if (!out.ok) return res.status(out.httpStatus).json({ error: out.error, code: out.code });
  const full = await getConv(c.id);
  res.status(out.duplicate ? 200 : 201).json({ message: out.message, duplicate: !!out.duplicate, conversation: shape(full!) });
}

router.post('/conversations/:id/messages', (req, res) =>
  send(req, res, async () => {
    if (typeof req.body?.text !== 'string') return 'Type a message first.';
    return { kind: 'text', text: req.body.text, clientRef: req.body?.client_ref, channel: req.body?.channel === 'gupshup' ? 'gupshup' : 'flaxxa' };
  }).catch((e) => { console.error('waChat.send error:', e); res.status(500).json({ error: 'Could not send. Try again.' }); })
);

router.post('/conversations/:id/media', (req, res) =>
  send(req, res, async () => {
    const b64 = String(req.body?.base64 ?? '');
    if (!b64) return 'No file received.';
    // Reject by size before decoding: base64 is a third bigger than the bytes it carries.
    if (b64.length > Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 8) return `That file is too large. The limit is ${Math.floor(MAX_MEDIA_BYTES / 1048576)} MB.`;
    return {
      kind: 'media', bytes: Buffer.from(b64, 'base64'), mime: String(req.body?.mime ?? ''),
      filename: String(req.body?.filename ?? 'file').slice(0, 200), caption: typeof req.body?.caption === 'string' ? req.body.caption : '',
      clientRef: req.body?.client_ref, wallRef: req.body?.wall_ref ? String(req.body.wall_ref) : undefined,
      channel: req.body?.channel === 'gupshup' ? 'gupshup' : 'flaxxa',
    };
  }).catch((e) => { console.error('waChat.media error:', e); res.status(500).json({ error: 'Could not send. Try again.' }); })
);

router.post('/conversations/:id/template', (req, res) =>
  send(req, res, async () => {
    if (!req.body?.name) return 'Choose a template.';
    const b64 = req.body?.base64 ? String(req.body.base64) : '';
    if (b64.length > Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 8) return `That file is too large. The limit is ${Math.floor(MAX_MEDIA_BYTES / 1048576)} MB.`;
    return {
      kind: 'template', name: String(req.body.name), language: String(req.body.language ?? 'en'),
      params: Array.isArray(req.body.params) ? req.body.params.map(String) : [], clientRef: req.body?.client_ref,
      wallRef: req.body?.wall_ref ? String(req.body.wall_ref) : undefined,
      channel: req.body?.channel === 'gupshup' ? 'gupshup' : 'flaxxa',
      file: b64 ? { bytes: Buffer.from(b64, 'base64'), mime: String(req.body?.mime ?? ''), filename: String(req.body?.filename ?? 'file').slice(0, 200) } : undefined,
    };
  }).catch((e) => { console.error('waChat.template error:', e); res.status(500).json({ error: 'Could not send. Try again.' }); })
);

/**
 * The approved template for sending a printed brick's picture to a donor who has not written in 24 hours
 * (a picture header; body {{1}} donor name, {{2}} the seva). Its name is FLAXXA_SEVA_THANKS_TEMPLATE.
 * Answers { template: null, reason } when none is set up or WhatsApp has not approved it yet, so the screen
 * can say so instead of offering a send that would be refused.
 */
router.get('/brick-template', async (_req, res) => {
  const name = (process.env.FLAXXA_SEVA_THANKS_TEMPLATE ?? '').trim();
  if (!name) return res.json({ template: null, reason: 'not_set' });
  try {
    const t = (await chatTemplates()).find((x) => x.name === name);
    if (!t) return res.json({ template: null, reason: 'not_approved' });
    if (t.header !== 'IMAGE') return res.json({ template: null, reason: 'no_picture_header' });
    res.json({ template: t });
  } catch (e) {
    console.error('waChat.brick-template error:', (e as Error).message);
    res.json({ template: null, reason: 'unavailable' });
  }
});

/* Campaigns from the WhatsApp CRM: each run's delivery, answers, giving and check-ins (services/waCampaigns.ts). */
router.get('/campaigns', async (_req, res) => {
  try {
    res.json({ campaigns: await listCampaigns() });
  } catch (e) {
    console.error('waChat.campaigns error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the campaigns.', campaigns: [] });
  }
});

/** Numbers to take out of the WhatsApp CRM (not on WhatsApp, or stopped marketing), as CSV. Before /:id. */
router.get('/campaigns/cleanup.csv', async (_req, res) => {
  try {
    const rows = await cleanupNumbers();
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const why: Record<string, string> = { not_on_whatsapp: 'Not on WhatsApp', opted_out: 'Stopped marketing messages' };
    const lines = [['Name', 'Phone', 'Reason', 'Last failed'].map(q).join(',')];
    for (const r of rows) lines.push([r.name ?? '', r.phone, why[r.reason] ?? r.reason, new Date(r.failed_at).toISOString().slice(0, 10)].map(q).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send('\ufeff' + lines.join('\n'));
  } catch (e) {
    console.error('waChat.campaigns cleanup error:', (e as Error).message);
    res.status(500).json({ error: 'Could not make the list.' });
  }
});

router.get('/campaigns/cleanup', async (_req, res) => {
  try {
    const rows = await cleanupNumbers();
    res.json({
      total: rows.length,
      not_on_whatsapp: rows.filter((r) => r.reason === 'not_on_whatsapp').length,
      opted_out: rows.filter((r) => r.reason === 'opted_out').length,
    });
  } catch (e) {
    console.error('waChat.campaigns cleanup error:', (e as Error).message);
    res.status(500).json({ error: 'Could not count the numbers.' });
  }
});

const campaignId = (req: Request) => {
  const id = String(req.params.id);
  return CAMPAIGN_ID_RE.test(id) ? id : null;
};
const tabOf = (v: unknown): Tab => ((TABS as readonly string[]).includes(String(v)) ? (String(v) as Tab) : 'all');

router.get('/campaigns/:id', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const campaign = await campaignSummary(id);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign });
  } catch (e) {
    console.error('waChat.campaign error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the campaign.' });
  }
});

/** One tab of a campaign's people, first PAGE_MAX rows, with an optional search (?tab=&q=). */
router.get('/campaigns/:id/people', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const r = await campaignPeople(id, tabOf(req.query.tab), String(req.query.q ?? '').slice(0, 60));
    if (!r) return res.status(404).json({ error: 'Campaign not found' });
    res.json(r);
  } catch (e) {
    console.error('waChat.campaign people error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the list.' });
  }
});

/** One tab as a CSV file, everyone in it. */
router.get('/campaigns/:id/export', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const csv = await campaignCsv(id, tabOf(req.query.tab));
    if (csv === null) return res.status(404).json({ error: 'Campaign not found' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(csv);
  } catch (e) {
    console.error('waChat.campaign export error:', (e as Error).message);
    res.status(500).json({ error: 'Could not export the list.' });
  }
});

/** Donations through the campaign's link (its utm_campaign tag), where they came from, and tags to pick from. */
router.get('/campaigns/:id/link', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const [r, suggestions] = await Promise.all([linkDonations(id), tagSuggestions(id)]);
    if (!r) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ ...r, suggestions: suggestions ?? [] });
  } catch (e) {
    console.error('waChat.campaign link error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the link donations.' });
  }
});

router.get('/campaigns/:id/link-export', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const csv = await linkCsv(id);
    if (csv === null) return res.status(404).json({ error: 'Campaign not found' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(csv);
  } catch (e) {
    console.error('waChat.campaign link export error:', (e as Error).message);
    res.status(500).json({ error: 'Could not export the list.' });
  }
});

/** Set the campaign's link tag (admin). Body { tag }: a utm_campaign, '' for "no link", or null for the template name. */
router.put('/campaigns/:id/tag', authorize('admin'), async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  const raw = req.body?.tag;
  const tag = raw === null || raw === undefined ? null : String(raw).trim();
  if (tag !== null && tag.length > 120) return res.status(400).json({ error: 'That tag is too long.' });
  try {
    if (!(await setTag(id, tag, req.user?.userId ?? null))) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ ok: true });
  } catch (e) {
    console.error('waChat.campaign tag error:', (e as Error).message);
    res.status(500).json({ error: 'Could not save the tag.' });
  }
});

/** The gate screen: who said Yes and has not come yet, or a search across everyone (?q=). */
router.get('/campaigns/:id/gate', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const [list, counts] = await Promise.all([gateList(id, String(req.query.q ?? '').slice(0, 60)), gateCounts(id)]);
    if (!list || !counts) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ rows: list.rows, counts });
  } catch (e) {
    console.error('waChat.campaign gate error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the gate list.' });
  }
});

router.post('/campaigns/:id/checkin', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    const r = await checkIn(id, { phone: req.body?.phone, name: req.body?.name }, req.user?.userId ?? null);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    res.json(r);
  } catch (e) {
    console.error('waChat.campaign checkin error:', (e as Error).message);
    res.status(500).json({ error: 'Could not check them in. Try again.' });
  }
});

router.delete('/campaigns/:id/checkin/:phone', async (req, res) => {
  const id = campaignId(req);
  if (!id) return res.status(404).json({ error: 'Campaign not found' });
  try {
    res.json({ removed: await undoCheckIn(id, String(req.params.phone)) });
  } catch (e) {
    console.error('waChat.campaign undo checkin error:', (e as Error).message);
    res.status(500).json({ error: 'Could not undo. Try again.' });
  }
});

router.get('/templates', async (req, res) => {
  try {
    res.json({ templates: await chatTemplates(req.query.refresh === '1') });
  } catch (e) {
    console.error('waChat.templates error:', (e as Error).message);
    res.status(502).json({ error: 'Could not load the template list from WhatsApp.', templates: [] });
  }
});

const BLOCKED_MESSAGE = 'This file was blocked for safety. DRM only opens pictures, video, audio, PDF and ordinary documents.';

// A picture or file in a chat, served by DRM (a private link the browser could not open on its own).
/* Admin-only deletes. They remove the message or chat from DRM (and its stored files); the donor's own
   WhatsApp is not touched. */
async function dropFiles(keys: Array<string | null>) {
  for (const k of keys) {
    if (!k) continue;
    if (k.startsWith('db:')) await pool.query(`DELETE FROM wa_media WHERE id::text = $1`, [k.slice(3)]).catch(() => undefined);
    else await deleteObject(k).catch(() => undefined);
  }
}

router.delete('/messages/:id', authorize('admin'), async (req, res) => {
  if (!idOk(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const r = await pool.query(`DELETE FROM wa_messages WHERE id = $1 RETURNING conversation_id, media_key`, [req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
  const convId = r.rows[0].conversation_id;
  await dropFiles([r.rows[0].media_key]);
  // The chat list shows the latest message, so point it at whatever is now the latest.
  await pool.query(
    `UPDATE wa_conversations c SET
       last_message_at = l.created_at, last_message_dir = l.direction,
       last_message_text = COALESCE(NULLIF(l.body, ''), '[' || l.msg_type || ']'), updated_at = NOW()
     FROM (SELECT created_at, direction, body, msg_type FROM wa_messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1) l
     WHERE c.id = $1`, [convId]);
  await pool.query(
    `UPDATE wa_conversations SET last_message_at = NULL, last_message_dir = NULL, last_message_text = NULL, updated_at = NOW()
     WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM wa_messages WHERE conversation_id = $1)`, [convId]);
  publish({ t: 'conv', c: convId });
  res.json({ ok: true });
});

router.delete('/conversations/:id', authorize('admin'), async (req, res) => {
  if (!idOk(req.params.id)) return res.status(404).json({ error: 'Conversation not found' });
  const keys = (await pool.query(`SELECT media_key FROM wa_messages WHERE conversation_id = $1 AND media_key IS NOT NULL`, [req.params.id])).rows.map((x) => x.media_key);
  const r = await pool.query(`DELETE FROM wa_conversations WHERE id = $1`, [req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'Conversation not found' });
  await dropFiles(keys);
  publish({ t: 'conv', c: String(req.params.id) });
  res.json({ ok: true });
});

router.get('/messages/:id/media', async (req, res) => {
  if (!idOk(req.params.id)) return res.status(404).json({ error: 'Not found' });
  let m = (await pool.query(`SELECT media_key, media_mime, media_name, media_blocked FROM wa_messages WHERE id = $1`, [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: 'Not found' });
  if (m.media_blocked) return res.status(403).json({ error: BLOCKED_MESSAGE });
  if (!m.media_key) {
    // The copy failed when the message arrived; try once more from the provider's link.
    await persistInboundMedia(req.params.id);
    m = (await pool.query(`SELECT media_key, media_mime, media_name, media_blocked FROM wa_messages WHERE id = $1`, [req.params.id])).rows[0];
    if (m?.media_blocked) return res.status(403).json({ error: BLOCKED_MESSAGE });
    if (!m?.media_key) return res.status(404).json({ error: 'This file is no longer available.' });
  }
  const bytes = await loadMedia(m.media_key);
  if (!bytes) return res.status(404).json({ error: 'This file is no longer available.' });
  // Checked again on the way out, so a file stored before these rules (a zip, a program) is never handed over.
  const verdict = inboundVerdict(bytes, m.media_mime || '', m.media_name || '');
  if (!verdict.ok) return res.status(403).json({ error: BLOCKED_MESSAGE });
  // Shown inside the page only for pictures, video and audio; everything else is a download the person asks for.
  const inline = /^(image\/(jpeg|png|webp)|video\/|audio\/)/.test(verdict.mime);
  res.setHeader('Content-Type', verdict.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${String(m.media_name || 'file').replace(/[^\w.\- ]/g, '_')}"`);
  res.send(bytes);
});

export default router;

/* ------------------------------------------------------------------ webhook */

/**
 * Where the provider's events arrive (forwarded by the WhatsApp CRM, in Meta's format). Public, so it is
 * guarded by a shared secret; with none set it refuses everything. It answers 200 for any body it could
 * read - a retry storm helps nobody - and 401/503 only for the credential.
 */
export const webhookRouter = Router();

function secretOk(given: unknown, want: string): boolean {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

webhookRouter.post('/', async (req, res) => {
  const want = process.env.WA_CHAT_WEBHOOK_SECRET;
  if (!want) return res.status(503).json({ error: 'WhatsApp chat webhook is not configured (WA_CHAT_WEBHOOK_SECRET).' });
  if (!secretOk(req.headers['x-webhook-secret'], want)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const r = await ingestWebhook(req.body);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('wa webhook error:', (e as Error).message);
    res.json({ ok: true });
  }
});

/**
 * Events from the Gupshup number, passed on by the HKM site (Gupshup has one callback address and it is the site's).
 * Same shared secret as above. Body: Gupshup's own callback JSON, untouched. See services/gupshupChat.ts.
 */
webhookRouter.post('/gupshup', async (req, res) => {
  const want = process.env.WA_CHAT_WEBHOOK_SECRET;
  if (!want) return res.status(503).json({ error: 'WhatsApp chat webhook is not configured (WA_CHAT_WEBHOOK_SECRET).' });
  if (!secretOk(req.headers['x-webhook-secret'], want)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const r = await ingestGupshup(req.body);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('gupshup webhook error:', (e as Error).message);
    res.json({ ok: true });
  }
});

/**
 * Omni Suite's outbound webhook (Developer > API > Outbound webhooks). Every delivery is signed:
 *   X-Omnio-Signature: t=<unix_ts>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the whsec_ secret>, valid for 5 minutes.
 * The secret is OMNIO_WEBHOOK_SECRET. Verified events are kept in wa_omni_events (the last 300) while the reply format
 * is being wired in; see services/omniInbound.ts.
 */
webhookRouter.post('/omni', async (req, res) => {
  const secret = process.env.OMNIO_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'Omni webhook is not configured (OMNIO_WEBHOOK_SECRET).' });
  const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
  if (!raw || !omniSignatureOk(String(req.headers['x-omnio-signature'] ?? ''), raw, secret)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const r = await ingestOmni(req.body, raw.toString('utf8'));
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('omni webhook error:', (e as Error).message);
    res.json({ ok: true });
  }
});

/**
 * A message the HKM site just sent through its Gupshup number (a donation receipt, a pending-payment reminder), with what
 * the delivery events never carry: who it went to and what it said. Same shared secret. The site reports it right after
 * Gupshup accepts it; the chat keeps it (completing the short record a delivery event may already have made).
 * Body: { phone, message_id, kind?: 'receipt' | 'pending', label?, text, sent_at? }
 */
webhookRouter.post('/gupshup-sent', async (req, res) => {
  const want = process.env.WA_CHAT_WEBHOOK_SECRET;
  if (!want) return res.status(503).json({ error: 'WhatsApp chat webhook is not configured (WA_CHAT_WEBHOOK_SECRET).' });
  if (!secretOk(req.headers['x-webhook-secret'], want)) return res.status(401).json({ error: 'Unauthorized' });
  const b = req.body ?? {};
  const key = phoneKey(String(b.phone ?? ''));
  const messageId = String(b.message_id ?? '').trim().slice(0, 60);
  if (!isValidKey(key) || !messageId) return res.status(400).json({ error: 'phone and message_id are required.' });
  const kind = String(b.kind ?? '');
  // A named campaign sent from outside the site (e.g. a Gupshup template sent by hand).
  const custom = String(b.campaign_name ?? '').trim().slice(0, 100);
  const sentAt = b.sent_at ? new Date(String(b.sent_at)) : new Date();
  try {
    const r = await recordGupshupOutbound({
      phone: key,
      providerMsgId: messageId,
      body: String(b.text ?? '').trim().slice(0, 4000) || null,
      templateName: String(b.label ?? '').trim().slice(0, 120) || null,
      campaignId: custom ? `site-${custom.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)}` : siteCampaignId(kind),
      campaignName: custom ? custom : kind === 'receipt' ? 'Donation receipt (HKM site)' : kind === 'pending' ? 'Pending-payment reminder (HKM site)' : SITE_CAMPAIGN_NAME,
      status: 'sent',
      at: Number.isNaN(sentAt.getTime()) ? new Date() : sentAt,
    });
    res.json({ ok: true, stored: !!r, created: !!r?.created });
  } catch (e) {
    // Unlike the delivery events this tells the site it failed (it only logs it; the donor's message has gone).
    console.error('gupshup-sent error:', (e as Error).message);
    res.status(500).json({ error: 'Could not keep the message.' });
  }
});

/**
 * Messages a bulk campaign sent, passed on by the WhatsApp CRM as it sends. Same shared secret as above.
 * Body: { campaign: { id, name, template }, messages: [{ phone, name?, wamid, sentAt, body? }] }, up to 500 at a time.
 * Unlike the provider's events this answers an error when it could not keep the batch, so the CRM can try again;
 * a repeat is harmless (see recordCampaignSends).
 */
webhookRouter.post('/campaign', async (req, res) => {
  const want = process.env.WA_CHAT_WEBHOOK_SECRET;
  if (!want) return res.status(503).json({ error: 'WhatsApp chat webhook is not configured (WA_CHAT_WEBHOOK_SECRET).' });
  if (!secretOk(req.headers['x-webhook-secret'], want)) return res.status(401).json({ error: 'Unauthorized' });
  const b = req.body ?? {};
  const c = b.campaign ?? {};
  const messages = Array.isArray(b.messages) ? b.messages : null;
  if (!c.id || !c.template || !messages) return res.status(400).json({ error: 'campaign {id, template} and messages [] are required.' });
  if (messages.length > CAMPAIGN_BATCH_MAX) return res.status(413).json({ error: `Send ${CAMPAIGN_BATCH_MAX} messages or fewer at a time.` });
  try {
    const r = await recordCampaignSends(
      { id: String(c.id), name: String(c.name ?? ''), template: String(c.template) },
      messages.map((m: Record<string, unknown>) => ({
        phone: String(m.phone ?? ''),
        name: m.name ? String(m.name) : null,
        wamid: m.wamid ? String(m.wamid) : null,
        sentAt: m.sentAt ? String(m.sentAt) : null,
        body: m.body ? String(m.body) : null,
        status: m.status ? String(m.status) : null,
      }))
    );
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('wa campaign webhook error:', (e as Error).message);
    res.status(500).json({ error: 'Could not keep the campaign messages.' });
  }
});
