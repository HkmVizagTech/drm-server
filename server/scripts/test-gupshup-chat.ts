// The Gupshup number in the WhatsApp chat: donors' messages, ticks, what the site sent, and sending text from it.
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-gupshup-chat.ts
import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
import '../src/bootTimezone';
process.env.WA_CHAT_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.FLAXXA_TOKEN = 'test-flaxxa';
process.env.GUPSHUP_API_KEY = 'test-gs-key';
process.env.GUPSHUP_APP_NAME = 'testapp';
process.env.GUPSHUP_SOURCE_NUMBER = '919000000000';
delete process.env.WA_SEND_ALLOWLIST;
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { generateToken } from '../src/middleware/auth';
import waChatRoutes, { webhookRouter } from '../src/routes/waChat';
import { recordGupshupOutbound } from '../src/services/gupshupChat';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error(`Refusing to run on "${dbName}". Use a _test database.`); process.exit(1); }

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 500));
  if (!ok) failures++;
};

// Gupshup and Flaxxa, stood in for: what was asked of them is kept.
const asked: { url: string; body: string }[] = [];
let gsReply: Record<string, unknown> = { status: 'submitted', messageId: 'gs-msg-1' };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const u = String(url);
  if (u.includes('api.gupshup.io')) {
    asked.push({ url: u, body: String(init?.body ?? '') });
    return new Response(JSON.stringify(gsReply), { status: 200 });
  }
  if (u.includes('wapi.flaxxa.com')) {
    asked.push({ url: u, body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ status: 'success', message_id: 77 }), { status: 200 });
  }
  return realFetch(url as never, init);
}) as typeof fetch;

const ev = {
  text: (id: string, from: string, text: string, ts = Date.now()) => ({ app: 'testapp', timestamp: ts, version: 2, type: 'message', payload: { id, source: from, type: 'text', payload: { text }, sender: { phone: from, name: 'Test Donor' } } }),
  quick: (id: string, from: string, title: string) => ({ app: 'testapp', timestamp: Date.now(), version: 2, type: 'message', payload: { id, source: from, type: 'quick_reply', payload: { title }, sender: { phone: from, name: 'Test Donor' } } }),
  tick: (id: string, dest: string, type: string, extra: Record<string, unknown> = {}) => ({ app: 'testapp', timestamp: Date.now(), version: 2, type: 'message-event', payload: { id, gsId: `gs-${id}`, type, destination: dest, payload: { ts: Math.floor(Date.now() / 1000), whatsappMessageId: `wamid-${id}`, ...extra } } }),
};

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE wa_messages, wa_conversations, people, users RESTART IDENTITY CASCADE`);
  const ADMIN = '11111111-1111-1111-1111-111111111111';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role, active) VALUES ($1,'Admin','a@t','x','admin',true)`, [ADMIN]);
  const app = express().use(express.json());
  app.use('/api/wa-chat-webhook', webhookRouter);
  app.use('/api/wa-chat', waChatRoutes);
  const server = app.listen(0); await new Promise((ok) => server.once('listening', ok));
  const port = (server.address() as any).port;
  const call = (method: string, path: string, body?: unknown, hdr: Record<string, string> = {}, auth = true) => new Promise<any>((ok, bad) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = { ...hdr };
    if (auth) headers.authorization = `Bearer ${generateToken({ userId: ADMIN, email: 'a@t', role: 'admin' } as any)}`;
    if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = String(Buffer.byteLength(data)); }
    const req = http.request({ port, path, method, headers }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ status: res.statusCode, body: d ? JSON.parse(d) : {} })); });
    req.on('error', bad); if (data) req.write(data); req.end();
  });
  const hook = (body: unknown, secret = 'test-webhook-secret') => call('POST', '/api/wa-chat-webhook/gupshup', body, { 'x-webhook-secret': secret }, false);
  const conv = async (phone: string) => (await pool.query(`SELECT * FROM wa_conversations WHERE phone = $1`, [phone])).rows[0];
  const msgs = async (phone: string) => (await pool.query(`SELECT m.* FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id WHERE c.phone = $1 ORDER BY m.created_at, m.id`, [phone])).rows;

  // ---- the door
  check('wrong secret is refused', (await hook(ev.text('a1', '919811111111', 'hi'), 'nope')).status === 401);
  check('no secret at all is refused', (await call('POST', '/api/wa-chat-webhook/gupshup', ev.text('a1', '919811111111', 'hi'), {}, false)).status === 401);
  check('nothing was stored by the refused ones', (await pool.query(`SELECT COUNT(*)::int AS n FROM wa_messages`)).rows[0].n === 0);

  // ---- a donor writes to the Gupshup number
  const r1 = await hook(ev.text('in-1', '919811111111', 'Hare Krishna'));
  check('a donor message is taken', r1.status === 200 && r1.body.messages === 1, r1.body);
  const c1 = await conv('9811111111');
  const m1 = await msgs('9811111111');
  check('it is in their chat, on the Gupshup number', m1.length === 1 && m1[0].channel === 'gupshup' && m1[0].direction === 'inbound' && m1[0].body === 'Hare Krishna', m1);
  check("it opens the Gupshup window, not Flaxxa's", !!c1.gupshup_last_inbound_at && c1.last_inbound_at === null, c1);
  check('the chat shows unread', c1.unread_count === 1 && c1.last_message_text === 'Hare Krishna', c1);
  const shaped = (await call('GET', `/api/wa-chat/conversations/${c1.id}`)).body;
  const sc = shaped.conversation ?? shaped;
  check('the screen is told the windows apart', sc.gupshup_window_open === true && sc.window_open === false, sc);
  await hook(ev.text('in-1', '919811111111', 'Hare Krishna'));
  check('the same event twice is stored once', (await msgs('9811111111')).length === 1);
  await hook(ev.quick('in-2', '919811111111', 'Yes'));
  check('a button answer is marked as one', (await msgs('9811111111')).some((m) => m.reply_kind === 'button' && m.body === 'Yes'));
  await hook(ev.text('in-3', '919811111111', 'STOP'));
  check('STOP opts the donor out', (await conv('9811111111')).opted_out === true);
  await hook(ev.text('in-4', '919811111111', 'START'));
  check('START brings them back', (await conv('9811111111')).opted_out === false);

  // ---- DRM sends text from the Gupshup number
  const sent = await call('POST', `/api/wa-chat/conversations/${c1.id}/messages`, { text: 'Thank you', channel: 'gupshup', client_ref: 'r1' });
  check('text goes out through Gupshup', sent.status === 201 && sent.body.message.channel === 'gupshup', sent.body);
  const gsCall = asked.find((a) => a.url.includes('api.gupshup.io/wa/api/v1/msg'));
  const form = new URLSearchParams(gsCall?.body ?? '');
  check('with the right sender, destination and text', form.get('source') === '919000000000' && form.get('destination') === '919811111111' && JSON.parse(form.get('message') ?? '{}').text === 'Thank you' && form.get('src.name') === 'testapp', gsCall);
  const out1 = (await msgs('9811111111')).find((m) => m.direction === 'outbound');
  check('the message keeps Gupshup\'s id', out1?.provider_msg_id === 'gs-msg-1' && out1.status === 'sent', out1);
  await hook(ev.tick('gs-msg-1', '919811111111', 'delivered'));
  check('delivered moves the tick', (await msgs('9811111111')).find((m) => m.provider_msg_id === 'gs-msg-1').status === 'delivered');
  await hook(ev.tick('gs-msg-1', '919811111111', 'read'));
  await hook(ev.tick('gs-msg-1', '919811111111', 'sent'));
  check('read stays read when a late "sent" arrives', (await msgs('9811111111')).find((m) => m.provider_msg_id === 'gs-msg-1').status === 'read');
  check('no second record was made for DRM\'s own message', (await msgs('9811111111')).filter((m) => m.direction === 'outbound').length === 1);
  const dup = await call('POST', `/api/wa-chat/conversations/${c1.id}/messages`, { text: 'Thank you', channel: 'gupshup', client_ref: 'r1' });
  check('a double click sends once', dup.status === 200 && dup.body.duplicate === true && asked.filter((a) => a.url.includes('gupshup')).length === 1);

  // ---- Gupshup refuses, and what it cannot do yet
  gsReply = { status: 'error', message: 'Message outside the 24 hour window' };
  const bad = await call('POST', `/api/wa-chat/conversations/${c1.id}/messages`, { text: 'Again', channel: 'gupshup', client_ref: 'r2' });
  check('a refusal shows as a failed message with its reason', bad.status === 201 && bad.body.message.status === 'failed' && /24 hour/.test(bad.body.message.error), bad.body);
  gsReply = { status: 'submitted', messageId: 'gs-msg-3' };
  const media = await call('POST', `/api/wa-chat/conversations/${c1.id}/media`, { base64: 'AAAA', mime: 'image/png', filename: 'a.png', channel: 'gupshup' });
  check('a picture is not sent from the Gupshup number (yet)', media.status >= 400 && media.status < 500, media);

  // ---- Flaxxa is untouched
  const fl = await call('POST', `/api/wa-chat/conversations/${c1.id}/messages`, { text: 'On Flaxxa', client_ref: 'r3' });
  check('no channel = the Flaxxa number, as before', fl.status === 201 && fl.body.message.channel === 'flaxxa' && asked.some((a) => a.url.includes('wapi.flaxxa.com')), fl.body);
  const list = (await call('GET', `/api/wa-chat/conversations/${c1.id}/messages`)).body;
  check('the message list says which number each went through', list.messages.some((m: any) => m.channel === 'gupshup') && list.messages.some((m: any) => m.channel === 'flaxxa'), list.messages?.map((m: any) => m.channel));
  const st = (await call('GET', '/api/wa-chat/status')).body;
  check('the status says Gupshup is set up', st.gupshup?.configured === true, st);

  // ---- what the HKM site sent (receipts, reminders): events for messages DRM never sent
  await hook(ev.tick('site-1', '919822222222', 'sent'));
  await hook(ev.tick('site-1', '919822222222', 'sent'));
  const sm = await msgs('9822222222');
  check('an event for a site message makes one record', sm.length === 1 && sm[0].channel === 'gupshup' && sm[0].direction === 'outbound' && sm[0].campaign_id === 'site-gupshup', sm);
  await hook(ev.tick('site-1', '919822222222', 'delivered'));
  await hook(ev.tick('site-1', '919822222222', 'read'));
  check('its ticks are followed', (await msgs('9822222222'))[0].status === 'read');
  const sc2 = await conv('9822222222');
  check('a chat that holds only that stays out of the inbox', sc2.campaign_only === true);
  const inbox = (await call('GET', '/api/wa-chat/conversations')).body.conversations;
  check('the inbox does not list it', !inbox.some((c: any) => c.phone === '9822222222') && inbox.some((c: any) => c.phone === '9811111111'), inbox.map((c: any) => c.phone));
  const camp = (await call('GET', '/api/wa-chat/conversations?filter=campaign')).body.conversations;
  check('the Campaign filter finds it', camp.some((c: any) => c.phone === '9822222222'));
  await hook(ev.tick('site-2', '919833333333', 'failed', { code: 131026, reason: 'Receiver is incapable of receiving this message' }));
  const fm = (await msgs('9833333333'))[0];
  check('a failed site message shows why', fm?.status === 'failed' && /131026/.test(fm.error) && /incapable/.test(fm.error), fm);
  await hook(ev.text('in-9', '919822222222', 'Thank you for the receipt'));
  check('when the donor writes back, the chat joins the inbox', (await conv('9822222222')).campaign_only === false);

  // ---- what the site says it sent (the wording the events never carry)
  const siteSent = async (body: Record<string, unknown>, secret = 'test-webhook-secret') => call('POST', '/api/wa-chat-webhook/gupshup-sent', body, { 'x-webhook-secret': secret }, false);
  check('the site report needs the secret', (await siteSent({ phone: '9855555555', message_id: 'rc-1', text: 'x' }, 'nope')).status === 401);
  check('and a phone and message id', (await siteSent({ phone: 'abc', message_id: 'rc-1' })).status === 400);
  const rs = await siteSent({ phone: '9855555555', message_id: 'rc-1', kind: 'receipt', label: 'Donation receipt', text: 'Donation receipt for Rs 1,500 - Brick seva sent to Radha.' });
  const rm = await msgs('9855555555');
  check('a receipt is kept with its wording, out of the inbox', rs.status === 200 && rm.length === 1 && /Brick seva/.test(rm[0].body) && rm[0].template_name === 'Donation receipt' && rm[0].campaign_name === 'Donation receipt (HKM site)' && (await conv('9855555555')).campaign_only === true, rm);
  await hook(ev.tick('rc-1', '919855555555', 'delivered'));
  await siteSent({ phone: '9855555555', message_id: 'rc-1', kind: 'receipt', label: 'Donation receipt', text: 'Donation receipt for Rs 1,500 - Brick seva sent to Radha.' });
  const rm2 = await msgs('9855555555');
  check('its delivery tick follows, and a repeat report adds nothing', rm2.length === 1 && rm2[0].status === 'delivered', rm2);
  await hook(ev.tick('rc-2', '919866666666', 'sent'));
  await siteSent({ phone: '9866666666', message_id: 'rc-2', kind: 'pending', label: 'Pending-payment reminder', text: 'Reminder: Rs 500 for Gau seva is waiting for Hari.' });
  const pm = await msgs('9866666666');
  check('a tick that came first is completed by the report', pm.length === 1 && /Gau seva/.test(pm[0].body) && pm[0].campaign_name === 'Pending-payment reminder (HKM site)', pm);

  await siteSent({ phone: '9877777777', message_id: 'gc-1', campaign_name: 'Gita Challenge (Male)', label: 'geeta_challenge_registration', text: 'Gita challenge: group link sent.' });
  const gc = (await call('GET', '/api/wa-chat/campaigns')).body.campaigns.find((c: any) => c.name === 'Gita Challenge (Male)');
  check('a hand-sent Gupshup campaign is listed under its own name', gc?.platform === 'gupshup' && gc.sent === 1, gc);
  const gl = (await call('GET', '/api/wa-chat/conversations?filter=campaign&channel=gupshup')).body.conversations;
  const flxL = (await call('GET', '/api/wa-chat/conversations?filter=campaign&channel=flaxxa')).body.conversations;
  check('the chat list can be limited to the Gupshup number', gl.some((c: any) => c.phone === '9855555555') && !flxL.some((c: any) => c.phone === '9855555555'), [gl.length, fl.length]);
  const camps = (await call('GET', '/api/wa-chat/campaigns')).body.campaigns;
  const rc = camps.find((c: any) => c.name === 'Donation receipt (HKM site)');
  check('a site campaign is listed as sent from the Gupshup number, with its own id', rc?.platform === 'gupshup' && rc.id === 'site-receipt', rc);

  // ---- DRM's own thank-you, recorded after its event already arrived
  await hook(ev.tick('thanks-1', '919844444444', 'delivered'));
  const rec = await recordGupshupOutbound({ phone: '9844444444', providerMsgId: 'thanks-1', body: 'Thank-you message sent for Annadana (template).', templateName: 'WhatsApp thanks', campaignId: 'wa-thanks', campaignName: 'WhatsApp thanks (Gupshup)', status: 'sent' });
  const tm = await msgs('9844444444');
  check('the send fills in the record the event made, once', tm.length === 1 && rec?.created === false && tm[0].campaign_id === 'wa-thanks' && /Annadana/.test(tm[0].body) && tm[0].status === 'delivered', tm);

  // ---- not set up
  const keep = process.env.GUPSHUP_API_KEY;
  delete process.env.GUPSHUP_API_KEY;
  const ns = await call('POST', `/api/wa-chat/conversations/${c1.id}/messages`, { text: 'x', channel: 'gupshup', client_ref: 'r9' });
  check('without Gupshup set up, it says so', ns.status === 503, ns);
  process.env.GUPSHUP_API_KEY = keep;

  // ---- junk is not an error
  check('junk is answered 200 and ignored', (await hook({ foo: 1 })).status === 200 && (await hook([{ type: 'user-event' }, { type: 'billing-event' }])).status === 200);

  server.close(); await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
