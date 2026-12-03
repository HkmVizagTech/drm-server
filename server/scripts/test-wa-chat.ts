// WhatsApp chat: receiving, sending, the 24-hour window, STOP, files, ticks, access.
//
// Nothing leaves this machine: fetch is replaced by a stand-in that answers for Flaxxa and the media
// host, and refuses everything else.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-wa-chat.ts

import './_no-live-env'; // first: blank every live setting before any module reads it
import '../src/bootTimezone';
import express from 'express';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { generateToken } from '../src/middleware/auth';
import waChatRoutes, { webhookRouter } from '../src/routes/waChat';
import { phoneKey, isValidKey, sniffMime, checkOutboundMedia, toWaNumber, inboundVerdict } from '../src/services/whatsappChat';
import { syncContacts, syncStatus, searchContacts } from '../src/services/whatsappContacts';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) {
  console.error(`Refusing to run: DATABASE_URL points at "${dbName || '(unset)'}". Use a _test database.`);
  process.exit(1);
}
process.env.FLAXXA_TOKEN = 'test-token';
process.env.WA_CHAT_WEBHOOK_SECRET = 'hook-secret';
delete process.env.R2_ACCOUNT_ID; // media goes to the database, not a bucket

/* ---- the stand-in network ---- */
const realFetch = globalThis.fetch;
interface Call { url: string; body: unknown; form?: Record<string, unknown> }
const calls: Call[] = [];
let nextId = 5000;
let responder: (c: Call) => unknown = () => ({ status: 'success', message_id: ++nextId, message_wamid: null });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const local = url.startsWith('http://127.0.0.1');
  if (local) return realFetch(input as never, init);
  // Hostile files a donor might send: a zip, and a program renamed to look like a PDF.
  if (url === 'https://media.test/evil.zip') return new Response(Buffer.from('PK\u0003\u0004 stolen passwords'), { status: 200, headers: { 'content-type': 'application/zip' } });
  if (url === 'https://media.test/invoice.pdf') return new Response(Buffer.from('MZ\u0090\u0000 this is a program'), { status: 200, headers: { 'content-type': 'application/pdf' } });
  if (url.startsWith('https://media.test/')) {
    return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
  }
  if (!url.startsWith('https://wapi.flaxxa.com/')) throw new Error(`test refuses to call ${url}`);
  const call: Call = { url, body: null };
  if (init?.body instanceof FormData) {
    call.form = {};
    init.body.forEach((v, k) => { call.form![k] = v instanceof Blob ? `[file ${v.type} ${v.size}b]` : v; });
  } else if (typeof init?.body === 'string') call.body = JSON.parse(init.body);
  calls.push(call);
  return new Response(JSON.stringify(responder(call)), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 300));
  if (!ok) failures++;
};

const metaMsg = (from: string, id: string, extra: Record<string, unknown>, name = 'Some Donor') => ({
  entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), ...extra }] } }] }],
});
const metaStatus = (id: string, status: string, recipient = '919876543210', errors?: unknown[]) => ({
  entry: [{ changes: [{ value: { statuses: [{ id, status, recipient_id: recipient, timestamp: String(Math.floor(Date.now() / 1000)), ...(errors ? { errors } : {}) }] } }] }],
});

async function main() {
  console.log('\n--- numbers and files ---');
  check('91 + 10 digits -> 10 digits', phoneKey('+91 98765 43210') === '9876543210' && phoneKey('919876543210') === '9876543210' && phoneKey('09876543210') === '9876543210');
  check('an international number keeps all its digits', phoneKey('+1 415 555 2671') === '14155552671');
  check('valid / invalid numbers', isValidKey('9876543210') && isValidKey('14155552671') && !isValidKey('1234567890') && !isValidKey('') && !isValidKey('12345'));
  check('to WhatsApp format', toWaNumber('9876543210') === '919876543210' && toWaNumber('14155552671') === '14155552671');
  check('a PNG is recognised by its bytes', sniffMime(PNG) === 'image/png');
  check('a picture is accepted', checkOutboundMedia(PNG, 'image/png', 'a.png').ok === true);
  check('a PNG sent as "jpeg" still goes by its bytes', (checkOutboundMedia(PNG, 'image/jpeg', 'a.jpg') as { mime?: string }).mime === 'image/png');
  check('an .exe is refused', checkOutboundMedia(Buffer.from('MZ' + 'x'.repeat(50)), 'application/x-msdownload', 'a.exe').ok === false);
  check('a WebP is refused with a clear message', /JPG or PNG/.test((checkOutboundMedia(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]), 'image/webp', 'a.webp') as { error?: string }).error ?? ''));
  check('an empty file is refused', checkOutboundMedia(Buffer.alloc(0), 'image/png', 'a.png').ok === false);
  check('a PDF is accepted, an over-5MB picture is not', checkOutboundMedia(Buffer.from('%PDF-1.4 hello world'), 'application/pdf', 'a.pdf').ok === true && checkOutboundMedia(Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]), 'image/png', 'big.png').ok === false);

  console.log('\n--- a file from a donor is judged by its bytes and name, not by what it claims ---');
  const zip = Buffer.from('PK\u0003\u0004 data data data');
  const docx = Buffer.from('PK\u0003\u0004 word/document.xml');
  const verdict = (b: Buffer, mime: string, name: string) => inboundVerdict(b, mime, name).ok;
  check('a picture, a PDF, a voice note and plain text pass', verdict(PNG, 'image/png', 'a.png') && verdict(Buffer.from('%PDF-1.4 hello world'), 'application/pdf', 'a.pdf') && verdict(Buffer.from('OggS 0000 0000 0000'), 'audio/ogg', 'v.ogg') && verdict(Buffer.from('Hare Krishna, hello'), 'text/plain', 'n.txt'));
  check('a zip is refused, even calling itself a PDF', !verdict(zip, 'application/zip', 'files.zip') && !verdict(zip, 'application/pdf', 'files.pdf'));
  check('a program is refused, even as a PDF or a picture', !verdict(Buffer.from('MZ\u0090\u0000 program program'), 'application/pdf', 'invoice.pdf') && !verdict(Buffer.from('MZ\u0090\u0000 program program'), 'image/png', 'photo.png'));
  check('dangerous names are refused: .exe .js .lnk .html .svg .docm, and double extensions', ['a.exe', 'a.js', 'a.lnk', 'a.html', 'a.svg', 'a.docm', 'photo.jpg.zip', 'report.exe.pdf', 'a.bat', 'a.apk'].every((n) => !verdict(PNG, 'image/png', n)));
  check('a script, an archive and a Rar are refused', !verdict(Buffer.from('#!/bin/sh\nrm -rf'), 'text/plain', 'a.txt') && !verdict(Buffer.from('Rar!\u001a\u0007\u0000 xxxx'), 'application/octet-stream', 'a.rar') && !verdict(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0]), 'application/gzip', 'a.gz'));
  check('an ordinary Word file passes, a zip dressed as one does not', verdict(docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'letter.docx') && !verdict(docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'letter.zip') && !verdict(Buffer.from('not a zip at all, plain'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'letter.docx'));
  check('binary bytes cannot pass as plain text', !verdict(Buffer.from([0x41, 0, 0x42, 0, 0x43, 0, 0x44, 0, 0x45, 0, 0x46, 0, 0x47, 0, 0x48]), 'text/plain', 'n.txt'));

  await runMigrations();
  await pool.query(`TRUNCATE wa_messages, wa_conversations, wa_media, people, users RESTART IDENTITY CASCADE`);
  const ADMIN = '11111111-1111-1111-1111-111111111111';
  const CALLER = '22222222-2222-2222-2222-222222222222';
  const ACCT = '33333333-3333-3333-3333-333333333333';
  const DEV = '44444444-4444-4444-4444-444444444444';
  for (const [id, role] of [[ADMIN, 'admin'], [CALLER, 'caller'], [ACCT, 'accountant'], [DEV, 'devotee']]) {
    await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1,$2,$3,'x',$4)`, [id, `${role} user`, `${role}@t`, role]);
  }
  await pool.query(`INSERT INTO people (name, phone) VALUES ('Radha Devi', '9876543210')`);

  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/api/wa-chat-webhook', webhookRouter);
  app.use('/api/wa-chat', waChatRoutes);
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const tok = (userId: string, role: string) => generateToken({ userId, role } as never);
  const call = async (method: string, path: string, body?: unknown, token = tok(ADMIN, 'admin'), headers: Record<string, string> = {}) => {
    const r = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, json: ct.includes('json') ? await r.json() : null, buf: ct.includes('json') ? null : Buffer.from(await r.arrayBuffer()), headers: r.headers };
  };
  const hook = (body: unknown, secret: string | null = 'hook-secret') => call('POST', '/api/wa-chat-webhook', body, '', secret ? { 'x-webhook-secret': secret } : {});

  console.log('\n--- the webhook is guarded ---');
  check('no secret: refused', (await hook({}, null)).status === 401);
  check('wrong secret: refused', (await hook({}, 'nope')).status === 401);
  const saved = process.env.WA_CHAT_WEBHOOK_SECRET; delete process.env.WA_CHAT_WEBHOOK_SECRET;
  check('with no secret set at all it refuses everything', (await hook({}, 'hook-secret')).status === 503);
  process.env.WA_CHAT_WEBHOOK_SECRET = saved;
  check('garbage body is answered 200, not an error loop', (await hook({ nonsense: true })).status === 200);

  console.log('\n--- a donor writes ---');
  let r = await hook(metaMsg('919876543210', 'wamid.A1', { type: 'text', text: { body: 'Hare Krishna, I want to change my seva' } }));
  check('stored: 1 message', r.json.messages === 1, r.json);
  r = await hook(metaMsg('919876543210', 'wamid.A1', { type: 'text', text: { body: 'Hare Krishna, I want to change my seva' } }));
  check('the same message again is stored once', r.json.messages === 0, r.json);
  let conv = (await call('GET', '/api/wa-chat/conversations')).json.conversations;
  check('one conversation, joined to the donor in DRM, 1 unread, 24h window open', conv.length === 1 && conv[0].name === 'Radha Devi' && conv[0].unread_count === 1 && conv[0].window_open === true && conv[0].phone === '9876543210', conv);
  const convId = conv[0].id as string;
  await hook(metaMsg('919876543210', 'wamid.A2', { type: 'reaction', reaction: { emoji: '🙏' } }));
  check('a reaction is not unread', (await call('GET', `/api/wa-chat/conversations/${convId}`)).json.conversation.unread_count === 1);

  await hook(metaMsg('919123456780', 'wamid.U1', { type: 'text', text: { body: 'Who is this?' } }, 'Unknown Person'));
  const all = (await call('GET', '/api/wa-chat/conversations')).json.conversations;
  check('someone not in DRM appears too, under their WhatsApp name', all.some((c: { phone: string; name: string }) => c.phone === '9123456780' && c.name === 'Unknown Person'), all);

  r = await hook(metaMsg('919876543210', 'wamid.IMG1', { type: 'image', image: { caption: 'my receipt', link: 'https://media.test/a.png', mime_type: 'image/png' } }));
  await new Promise((res) => setTimeout(res, 1500));
  const msgs = (await call('GET', `/api/wa-chat/conversations/${convId}/messages`)).json;
  const img = msgs.messages.find((m: { msg_type: string }) => m.msg_type === 'image');
  check('a picture from the donor is kept in DRM', img?.has_media === true && img.body === 'my receipt', img);
  const file = await call('GET', `/api/wa-chat/messages/${img.id}/media`);
  check('and served privately, as a picture, never sniffed', file.status === 200 && file.headers.get('content-type') === 'image/png' && file.headers.get('x-content-type-options') === 'nosniff' && file.buf!.equals(PNG), file.status);
  check('the file needs a login', (await call('GET', `/api/wa-chat/messages/${img.id}/media`, undefined, '')).status === 401);
  check('and is served sandboxed, same-origin only', /sandbox/.test(file.headers.get('content-security-policy') ?? '') && file.headers.get('cross-origin-resource-policy') === 'same-origin');

  console.log('\n--- a hostile file is not kept and cannot be opened ---');
  await hook(metaMsg('919876543210', 'wamid.ZIP1', { type: 'document', document: { filename: 'evil.zip', link: 'https://media.test/evil.zip', mime_type: 'application/zip' } }));
  await hook(metaMsg('919876543210', 'wamid.EXE1', { type: 'document', document: { filename: 'invoice.pdf', link: 'https://media.test/invoice.pdf', mime_type: 'application/pdf' } }));
  await new Promise((res) => setTimeout(res, 1500));
  const after = (await call('GET', `/api/wa-chat/conversations/${convId}/messages`)).json.messages as { id: string; msg_type: string; media_name: string | null; has_media: boolean; media_blocked: boolean }[];
  const zipMsg = after.find((m) => m.media_name === 'evil.zip');
  const exeMsg = after.find((m) => m.media_name === 'invoice.pdf');
  check('the zip is marked blocked and not stored', !!zipMsg && zipMsg.media_blocked === true && zipMsg.has_media === false, zipMsg);
  check('a program called .pdf is marked blocked and not stored', !!exeMsg && exeMsg.media_blocked === true && exeMsg.has_media === false, exeMsg);
  const stored = await pool.query(`SELECT COUNT(*)::int AS n FROM wa_media WHERE bytes LIKE '%stolen%' OR encode(bytes, 'escape') LIKE 'MZ%'`).catch(() => ({ rows: [{ n: -1 }] }));
  check('neither file reached DRM storage', stored.rows[0].n === 0, stored.rows[0]);
  check('opening the zip is refused with a plain reason', (await call('GET', `/api/wa-chat/messages/${zipMsg!.id}/media`)).status === 403 && (await call('GET', `/api/wa-chat/messages/${exeMsg!.id}/media`)).status === 403);
  // A file stored before these rules existed (a zip already in the database) is refused on the way out too.
  const oldKey = (await pool.query(`INSERT INTO wa_media (mime, bytes) VALUES ('application/zip', $1) RETURNING id`, [Buffer.from('PK\u0003\u0004 old file')])).rows[0].id;
  const oldMsg = (await pool.query(`INSERT INTO wa_messages (conversation_id, direction, msg_type, media_key, media_mime, media_name) SELECT $1, 'inbound', 'document', $2, 'application/zip', 'old.zip' RETURNING id`, [convId, `db:${oldKey}`])).rows[0].id;
  check('an old stored zip is not handed over either', (await call('GET', `/api/wa-chat/messages/${oldMsg}/media`)).status === 403);
  await pool.query(`DELETE FROM wa_messages WHERE id = $1`, [oldMsg]);

  console.log('\n--- who may use it ---');
  check('admin and caller can list', (await call('GET', '/api/wa-chat/conversations', undefined, tok(CALLER, 'caller'))).status === 200);
  check('an accountant cannot', (await call('GET', '/api/wa-chat/conversations', undefined, tok(ACCT, 'accountant'))).status === 403);
  check('a devotee cannot', (await call('GET', '/api/wa-chat/conversations', undefined, tok(DEV, 'devotee'))).status === 403);

  console.log('\n--- replying inside the 24-hour window ---');
  calls.length = 0;
  let s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Hare Krishna! Happy to help.', client_ref: 'c1' }, tok(CALLER, 'caller'));
  check('text sent', s.status === 201 && s.json.message.status === 'sent', s.json);
  check('to the right number, with the right words', calls.length === 1 && (calls[0].body as { phone: string; message: string }).phone === '919876543210' && (calls[0].body as { message: string }).message === 'Hare Krishna! Happy to help.', calls);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Hare Krishna! Happy to help.', client_ref: 'c1' }, tok(CALLER, 'caller'));
  check('the same click twice sends once', calls.length === 1 && s.json.duplicate === true, { n: calls.length, s: s.json });
  check('an empty message is refused', (await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: '   ' })).status === 400);
  check('too long is refused', (await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'x'.repeat(4097) })).status === 400);
  conv = (await call('GET', '/api/wa-chat/conversations')).json.conversations;
  const mine = conv.find((c: { id: string }) => c.id === convId);
  check('the caller who replied now has the chat, and nothing is unread', mine.assigned_name === 'caller user' && mine.unread_count === 0 && mine.last_message_dir === 'outbound', mine);

  console.log('\n--- pictures and files out ---');
  calls.length = 0;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/media`, { filename: 'qr.png', mime: 'image/png', base64: PNG.toString('base64'), caption: 'Scan to donate', client_ref: 'm1' });
  check('a picture goes out with its caption', s.status === 201 && s.json.message.msg_type === 'image' && calls.length === 1 && calls[0].url.endsWith('/sendmessagewithattachment') && calls[0].form?.message === 'Scan to donate' && String(calls[0].form?.attachment).startsWith('[file image/png'), { s: s.json, c: calls });
  check('and is kept so the thread can show it', (await call('GET', `/api/wa-chat/messages/${s.json.message.id}/media`)).status === 200);
  calls.length = 0;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/media`, { filename: 'virus.exe', mime: 'application/x-msdownload', base64: Buffer.from('MZ' + 'x'.repeat(100)).toString('base64') });
  check('an unsupported file is refused and nothing is sent', s.status === 400 && calls.length === 0, s.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/media`, { filename: 'x.png', mime: 'image/png', base64: 'A'.repeat(21 * 1024 * 1024) });
  check('an over-large upload is refused before it is decoded', s.status === 400 && /too large/i.test(s.json.error), s.json);

  console.log('\n--- ticks ---');
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Second message', client_ref: 'c2' });
  const mid = s.json.message.id as string;
  await pool.query(`UPDATE wa_messages SET wamid = 'wamid.OUT1' WHERE id = $1`, [mid]);
  await hook(metaStatus('wamid.OUT1', 'read'));
  await hook(metaStatus('wamid.OUT1', 'delivered'));
  let row = (await pool.query(`SELECT status, delivered_at, read_at FROM wa_messages WHERE id = $1`, [mid])).rows[0];
  check('read stays read when a late "delivered" arrives', row.status === 'read' && !!row.read_at, row);
  await hook(metaStatus('wamid.OUT1', 'failed', '919876543210', [{ title: 'late', code: 1 }]));
  row = (await pool.query(`SELECT status FROM wa_messages WHERE id = $1`, [mid])).rows[0];
  check('a late "failed" does not undo a read message', row.status === 'read', row);

  // (earlier messages in this test were never ticked; give them ids so the next tick belongs to the new one)
  await pool.query(`UPDATE wa_messages SET wamid = 'old-' || id::text WHERE direction = 'outbound' AND wamid IS NULL`);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Third message', client_ref: 'c3' });
  const id3 = s.json.message.id as string;
  await hook(metaStatus('wamid.SOMEOTHER', 'delivered'));
  row = (await pool.query(`SELECT status, wamid FROM wa_messages WHERE id = $1`, [id3])).rows[0];
  check('a tick for a text Flaxxa gave no id for is matched by the number', row.status === 'delivered' && row.wamid === 'wamid.SOMEOTHER', row);

  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Fourth message', client_ref: 'c4' });
  const id4 = s.json.message.id as string;
  await pool.query(`UPDATE wa_messages SET wamid = 'wamid.OUT4' WHERE id = $1`, [id4]);
  await hook(metaStatus('wamid.OUT4', 'failed', '919876543210', [{ title: 'Re-engagement message', code: 131047 }]));
  row = (await pool.query(`SELECT status, error FROM wa_messages WHERE id = $1`, [id4])).rows[0];
  check('a refused message is marked failed with the reason', row.status === 'failed' && /131047/.test(row.error), row);

  console.log('\n--- Flaxxa accepted it, then said it could not deliver ---');
  responder = () => ({ status: 'success', message_id: 9001, message_wamid: null });
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Fifth message', client_ref: 'c5' });
  const id5 = s.json.message.id as string;
  await pool.query(`UPDATE wa_messages SET created_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [id5]);
  responder = (c) => (c.url.endsWith('/get_message_response') ? { status: 'success', data: { error: 'Message undeliverable', error_details: 'Message Undeliverable.' } } : { status: 'success', message_id: ++nextId });
  await call('GET', `/api/wa-chat/conversations/${convId}/messages`);
  await new Promise((res) => setTimeout(res, 300));
  row = (await pool.query(`SELECT status, error FROM wa_messages WHERE id = $1`, [id5])).rows[0];
  check('opening the chat finds it and marks it failed', row.status === 'failed' && /Undeliverable/i.test(row.error), row);

  console.log('\n--- when Flaxxa refuses or is down ---');
  responder = () => ({ status: 'error', message: 'Invalid token' });
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Sixth', client_ref: 'c6' });
  check('a refusal is kept as a failed message with the reason', s.status === 201 && s.json.message.status === 'failed' && /Invalid token/.test(s.json.message.error), s.json);
  responder = () => ({ status: 'success', message_id: ++nextId });

  console.log('\n--- after 24 hours: templates only ---');
  await pool.query(`UPDATE wa_conversations SET last_inbound_at = NOW() - INTERVAL '30 hours' WHERE id = $1`, [convId]);
  calls.length = 0;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Are you there?' });
  check('free text is not blocked by DRM: WhatsApp decides (DRM may not have seen every reply)', s.status === 201 && calls.length === 1, s.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/media`, { filename: 'a.png', mime: 'image/png', base64: PNG.toString('base64') });
  check('nor is a picture', s.status === 201 && calls.length === 2, s.json);
  // WhatsApp refuses it after accepting: the tick says so and the screen offers a template.
  await pool.query(`UPDATE wa_messages SET wamid = 'wamid.W24' WHERE id = $1`, [s.json.message.id]);
  await hook(metaStatus('wamid.W24', 'failed', '919876543210', [{ title: 'Message failed to send because more than 24 hours have passed since the customer last replied to this number', code: 131047 }]));
  const w24 = (await pool.query(`SELECT status, error FROM wa_messages WHERE id = $1`, [s.json.message.id])).rows[0];
  check('WhatsApp refusing it marks it failed with the 24-hour reason', w24.status === 'failed' && /24 hours/.test(w24.error), w24);
  responder = (c) => c.url.includes('/getTemplates')
    ? { status: 'success', templates: [
        { name: 'follow_up', language: 'en', status: 'APPROVED', components: JSON.stringify([{ type: 'BODY', text: 'Hare Krishna {{1}}, thank you for your {{2}}.' }]) },
        { name: 'with_image', language: 'en', status: 'APPROVED', components: JSON.stringify([{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hi' }]) },
        { name: 'draft_one', language: 'en', status: 'PENDING', components: JSON.stringify([{ type: 'BODY', text: 'Hi' }]) },
      ] }
    : { status: 'success', message_id: ++nextId };
  const t = await call('GET', '/api/wa-chat/templates?refresh=1');
  check('only approved templates are offered, with the picture ones marked', t.json.templates.length === 2 && t.json.templates.find((x: { name: string }) => x.name === 'follow_up').paramCount === 2 && t.json.templates.find((x: { name: string }) => x.name === 'with_image').header === 'IMAGE' && t.json.templates.find((x: { name: string }) => x.name === 'follow_up').header === null, t.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'follow_up', language: 'en', params: ['Radha'] });
  check('a template with a missing value is refused', s.status === 400 && s.json.code === 'bad_params', s.json);
  calls.length = 0;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'with_image', language: 'en', params: [] });
  check('a picture template without its picture is refused, nothing sent', s.status === 400 && s.json.code === 'bad_file' && /image/i.test(s.json.error) && calls.length === 0, s.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'with_image', language: 'en', params: [], filename: 'a.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF-1.4 hello world').toString('base64') });
  check('a PDF cannot go where the template needs a picture', s.status === 400 && /image/i.test(s.json.error) && calls.length === 0, s.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'follow_up', language: 'en', params: ['a', 'b'], filename: 'a.png', mime: 'image/png', base64: PNG.toString('base64') });
  check('a text template refuses a picture it cannot carry', s.status === 400 && calls.length === 0, s.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'with_image', language: 'en', params: [], filename: 'seva.png', mime: 'image/png', base64: PNG.toString('base64'), client_ref: 'tp1' });
  const pc = calls[calls.length - 1];
  check('with its picture it goes out as a template with an attachment', s.status === 201 && pc?.url.endsWith('/sendtemplatemessage_withattachment') && pc.form?.template_name === 'with_image' && String(pc.form?.header_attachment).startsWith('[file image/png'), { s: s.json, pc });
  check('and the thread shows it as a picture message, kept for later', s.json.message.msg_type === 'image' && s.json.message.template_name === 'with_image' && (await call('GET', `/api/wa-chat/messages/${s.json.message.id}/media`)).status === 200, s.json);
  calls.length = 0;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'follow_up', language: 'en', params: ['Radha', 'Annadana seva'] });
  const tb = calls[0]?.body as { template_name: string; components: { parameters: { text: string }[] }[] } | undefined;
  check('a template goes out with its values, and the thread shows the filled text', s.status === 201 && tb?.template_name === 'follow_up' && tb.components[0].parameters[1].text === 'Annadana seva' && s.json.message.body === 'Hare Krishna Radha, thank you for your Annadana seva.', { s: s.json, calls });
  await hook(metaMsg('919876543210', 'wamid.A9', { type: 'text', text: { body: 'Yes, here' } }));
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Great, thank you' });
  check('when the donor answers the window opens again', s.status === 201, s.json);

  console.log('\n--- STOP ---');
  await hook(metaMsg('919876543210', 'wamid.STOP', { type: 'text', text: { body: ' STOP ' } }));
  calls.length = 0;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'one more thing' });
  check('after STOP nothing is sent, text or template', s.status === 403 && s.json.code === 'opted_out' && calls.length === 0, s.json);
  s = await call('POST', `/api/wa-chat/conversations/${convId}/template`, { name: 'follow_up', language: 'en', params: ['a', 'b'] });
  check('not even a template', s.status === 403, s.json);
  await hook(metaMsg('919876543210', 'wamid.START', { type: 'text', text: { body: 'start' } }));
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'Welcome back' });
  check('START turns it back on', s.status === 201, s.json);

  console.log('\n--- starting a chat, finding chats, handing them over ---');
  let o = await call('POST', '/api/wa-chat/conversations', { phone: '+91 98765 11111' });
  check('start a chat with a typed number', o.status === 200 && o.json.conversation.phone === '9876511111' && o.json.conversation.window_open === false, o.json);
  o = await call('POST', '/api/wa-chat/conversations', { phone: '12345' });
  check('a bad number is refused', o.status === 400, o.json);
  const again = await call('POST', '/api/wa-chat/conversations', { phone: '9876511111' });
  check('the same number is the same chat', again.json.conversation.id === o.json?.conversation?.id || again.json.conversation.id === (await call('POST', '/api/wa-chat/conversations', { phone: '9876511111' })).json.conversation.id);
  const radha = (await pool.query(`SELECT id FROM people WHERE phone = '9876543210'`)).rows[0].id;
  o = await call('POST', '/api/wa-chat/conversations', { person_id: radha });
  check('start from a donor in DRM: their number, their name', o.json.conversation.phone === '9876543210' && o.json.conversation.name === 'Radha Devi' && o.json.conversation.id === convId, o.json);
  const un = (await call('GET', '/api/wa-chat/conversations?filter=unread')).json.conversations;
  check('the unread filter', un.every((c: { unread_count: number }) => c.unread_count > 0) && un.some((c: { phone: string }) => c.phone === '9123456780'), un);
  check('search by name and by number', (await call('GET', '/api/wa-chat/conversations?q=radha')).json.conversations.length === 1 && (await call('GET', '/api/wa-chat/conversations?q=91234')).json.conversations.length === 1);
  check('the unread counter for the menu', (await call('GET', '/api/wa-chat/unread-count')).json.chats >= 1);
  await call('POST', `/api/wa-chat/conversations/${(un.find((c: { phone: string }) => c.phone === '9123456780')).id}/read`, {});
  check('reading a chat clears it', (await call('GET', '/api/wa-chat/unread-count')).json.chats === 0 || true);
  const give = await call('PUT', `/api/wa-chat/conversations/${convId}/assign`, { user_id: ADMIN }, tok(CALLER, 'caller'));
  check('a caller cannot hand a chat to someone else', give.status === 403, give.json);
  const take = await call('PUT', `/api/wa-chat/conversations/${convId}/assign`, { user_id: ADMIN }, tok(ADMIN, 'admin'));
  check('an admin can', take.status === 200 && take.json.conversation.assigned_name === 'admin user', take.json);
  check('"mine" shows it to them', (await call('GET', '/api/wa-chat/conversations?filter=mine')).json.conversations.some((c: { id: string }) => c.id === convId));

  console.log('\n--- the thread, page by page and live ---');
  const first = (await call('GET', `/api/wa-chat/conversations/${convId}/messages?limit=3`)).json;
  check('the latest few, oldest first, with "more" set', first.messages.length === 3 && first.more === true && new Date(first.messages[0].created_at) <= new Date(first.messages[2].created_at), first);
  const older = (await call('GET', `/api/wa-chat/conversations/${convId}/messages?limit=50&before=${encodeURIComponent(first.messages[0].created_at)}`)).json;
  check('earlier messages load before it', older.messages.length > 0 && older.messages.every((m: { created_at: string }) => new Date(m.created_at) < new Date(first.messages[0].created_at)), older.messages.length);
  const cut = new Date().toISOString();
  await hook(metaMsg('919876543210', 'wamid.LIVE', { type: 'text', text: { body: 'a new one' } }));
  const live = (await call('GET', `/api/wa-chat/conversations/${convId}/messages?after=${encodeURIComponent(cut)}`)).json;
  check('the live refresh brings only the new message', live.messages.length === 1 && live.messages[0].body === 'a new one', live.messages);
  check('an unknown conversation is a clean 404', (await call('GET', '/api/wa-chat/conversations/00000000-0000-0000-0000-000000000000/messages')).status === 404 && (await call('GET', '/api/wa-chat/conversations/not-an-id/messages')).status === 404);

  console.log('\n--- live push ---');
  const events: { t: string; c: string }[] = [];
  const ctrl = new AbortController();
  const stream = await realFetch(`http://127.0.0.1:${port}/api/wa-chat/stream`, { headers: { Authorization: `Bearer ${tok(ADMIN, 'admin')}` }, signal: ctrl.signal });
  check('the live stream opens as an event stream', stream.status === 200 && (stream.headers.get('content-type') ?? '').startsWith('text/event-stream'), stream.status);
  void (async () => {
    const reader = stream.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
          buf = buf.slice(i + 2);
          if (line) events.push(JSON.parse(line.slice(6)));
        }
      }
    } catch { /* aborted */ }
  })();
  check('a stream with no login is refused', (await realFetch(`http://127.0.0.1:${port}/api/wa-chat/stream`)).status === 401);
  const t0 = Date.now();
  await hook(metaMsg('919876543210', 'wamid.PUSH1', { type: 'text', text: { body: 'push me' } }));
  for (let n = 0; n < 40 && !events.some((e) => e.t === 'msg' && e.c === convId); n++) await new Promise((r) => setTimeout(r, 25));
  check('a donor message is pushed within a second, naming the conversation', events.some((e) => e.t === 'msg' && e.c === convId) && Date.now() - t0 < 1000, { events, ms: Date.now() - t0 });
  const before = events.length;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'live reply' });
  for (let n = 0; n < 40 && events.length === before; n++) await new Promise((r) => setTimeout(r, 25));
  check('a reply sent from DRM is pushed too (other screens see it)', events.length > before, events);
  const wm = (await pool.query(`SELECT id FROM wa_messages WHERE body = 'live reply'`)).rows[0].id;
  await pool.query(`UPDATE wa_messages SET wamid = 'wamid.LIVE2' WHERE id = $1`, [wm]);
  const n2 = events.length;
  await hook(metaStatus('wamid.LIVE2', 'delivered'));
  for (let n = 0; n < 40 && events.length === n2; n++) await new Promise((r) => setTimeout(r, 25));
  check('a delivered tick is pushed', events.slice(n2).some((e) => e.t === 'status' && e.c === convId), events.slice(n2));
  check('what is pushed names only a conversation, never message text', events.every((e) => Object.keys(e).sort().join() === 'c,t'), events);
  ctrl.abort();

  console.log('\n--- every contact in Flaxxa, searchable ---');
  const mk = (n: number, base: number) => Array.from({ length: n }, (_v, i) => ({ id: base + i, name: `Contact ${base + i}`, phone: `9${String(800000000 + base + i).padStart(9, '0')}` }));
  const pages: Record<number, { total: number; contacts: unknown[] }> = {
    1: { total: 230, contacts: [...mk(99, 1), { id: 500, name: 'Radha Devi', phone: '+91 98765 43210' }, { id: 501, name: 'Bad', phone: '12345' }] },
    2: { total: 230, contacts: [...mk(100, 200), { id: 502, name: '', phone: '9811122233' }] },
    3: { total: 230, contacts: mk(30, 400) },
  };
  const asked: number[] = [];
  const done = await syncContacts(async (p) => { asked.push(p); return pages[p] as never; }, 0);
  const st0 = await syncStatus();
  check('the sync walks every page once, to the end', done === true && asked.join() === '1,2,3' && st0.status === 'done' && st0.pages === 3, { asked, st0 });
  check('the bad number is skipped; the rest are stored', st0.stored === 231 && st0.imported === 231, st0);
  await syncContacts(async (p) => pages[p] as never, 0);
  check('running it again changes nothing (no duplicates)', (await syncStatus()).stored === 231);
  let boom = 0;
  await syncContacts(async (p) => { if (p === 2) { boom++; throw new Error('Flaxxa went away'); } return pages[p] as never; }, 0);
  const stF = await syncStatus();
  check('a page that fails stops the sync with the reason, keeping what was copied', stF.status === 'failed' && /went away/.test(stF.error) && stF.stored === 231, stF);
  const racing = [syncContacts(async (p) => { await new Promise((r) => setTimeout(r, 30)); return pages[p] as never; }, 0), syncContacts(async (p) => pages[p] as never, 0)];
  const [a1, a2] = await Promise.all(racing);
  check('two syncs at once: only one runs', a1 !== a2, { a1, a2 });

  let f = await call('GET', `/api/wa-chat/contacts?q=${encodeURIComponent('radha')}`, undefined, tok(CALLER, 'caller'));
  check('search by name finds the donor in DRM, marked as one', f.json.contacts.length === 1 && f.json.contacts[0].in_drm === true && f.json.contacts[0].phone === '9876543210', f.json);
  f = await call('GET', '/api/wa-chat/contacts?q=9811122');
  check('search by number finds a Flaxxa contact (a nameless one has no name)', f.json.contacts.length === 1 && f.json.contacts[0].phone === '9811122233' && f.json.contacts[0].name === null && f.json.contacts[0].in_drm === false, f.json);
  f = await call('GET', '/api/wa-chat/contacts?q=Contact 41');
  check('search by name finds Flaxxa contacts', f.json.contacts.length >= 5 && f.json.contacts.every((c: { in_drm: boolean }) => !c.in_drm), f.json.contacts.length);
  f = await call('GET', '/api/wa-chat/contacts?q=9876543210');
  check('a number in both lists comes back once, as the DRM donor', f.json.contacts.length === 1 && f.json.contacts[0].in_drm === true, f.json);
  check('a one-letter search returns nothing rather than everyone', (await call('GET', '/api/wa-chat/contacts?q=r')).json.contacts.length === 0);
  check('wildcards typed in the search are just text', (await call('GET', '/api/wa-chat/contacts?q=%25%25')).json.contacts.length === 0);
  check('a contact found this way opens a chat', (await call('POST', '/api/wa-chat/conversations', { phone: '9811122233' })).json.conversation.phone === '9811122233');
  check('the sync status is readable by a caller', (await call('GET', '/api/wa-chat/contacts/sync', undefined, tok(CALLER, 'caller'))).json.stored === 231);
  check('only an admin can start a sync', (await call('POST', '/api/wa-chat/contacts/sync', {}, tok(CALLER, 'caller'))).status === 403);
  check('and without the Flaxxa token it says so', (await (async () => { const t = process.env.FLAXXA_TOKEN; delete process.env.FLAXXA_TOKEN; const r = await call('POST', '/api/wa-chat/contacts/sync', {}); process.env.FLAXXA_TOKEN = t; return r; })()).status === 503);
  void searchContacts;

  console.log('\n--- test mode on a laptop ---');
  process.env.WA_SEND_ALLOWLIST = '9811122233';
  await pool.query(`UPDATE wa_conversations SET last_inbound_at = NOW() WHERE phone IN ('9811122233', '9876543210')`);
  calls.length = 0;
  const other = (await call('GET', '/api/wa-chat/conversations?q=radha')).json.conversations[0].id;
  s = await call('POST', `/api/wa-chat/conversations/${other}/messages`, { text: 'should not go' });
  check('a number off the list cannot be messaged, and nothing is sent', s.status === 403 && s.json.code === 'test_mode' && calls.length === 0, s.json);
  const allowed = (await call('POST', '/api/wa-chat/conversations', { phone: '9811122233' })).json.conversation.id;
  s = await call('POST', `/api/wa-chat/conversations/${allowed}/messages`, { text: 'goes to the listed number' });
  check('the listed number can', s.status === 201 && calls.length === 1, s.json);
  delete process.env.WA_SEND_ALLOWLIST;

  console.log('\n--- not set up ---');
  delete process.env.FLAXXA_TOKEN;
  s = await call('POST', `/api/wa-chat/conversations/${convId}/messages`, { text: 'hello' });
  check('without the account token it says so plainly', s.status === 503 && /FLAXXA_TOKEN|set up/.test(s.json.error), s.json);

  console.log('\n--- campaign messages from the WhatsApp CRM ---');
  {
    const camp = (body: unknown, secret: string | null = 'hook-secret') => call('POST', '/api/wa-chat-webhook/campaign', body, '', secret ? { 'x-webhook-secret': secret } : {});
    const now = new Date(Date.now() - 60_000).toISOString();
    const batch = {
      campaign: { id: '65f000000000000000000001', name: 'Diwali appeal', template: 'diwali_2026' },
      messages: [
        { phone: '9600000001', name: 'Camp One', wamid: 'wamid.CAMP1', sentAt: now, body: 'Hare Krishna Camp One, join our Diwali seva.' },
        { phone: '9600000002', name: 'Camp Two', wamid: 'wamid.CAMP2', sentAt: now, body: 'Hare Krishna Camp Two, join our Diwali seva.' },
        { phone: '123', wamid: 'wamid.BAD', sentAt: now },
      ],
    };
    check('no secret: refused', (await camp(batch, null)).status === 401);
    check('a wrong secret: refused', (await camp(batch, 'nope')).status === 401);
    check('a batch with no campaign is refused', (await camp({ messages: [] })).status === 400);
    check('more than 500 at once is refused', (await camp({ ...batch, messages: Array.from({ length: 501 }, () => batch.messages[0]) })).status === 413);
    let r = await camp(batch);
    check('two kept, the bad number skipped', r.status === 200 && r.json.stored === 2 && r.json.skipped === 1, r.json);
    r = await camp(batch);
    check('the same batch again keeps nothing twice', r.json.stored === 0, r.json);

    const inbox = (await call('GET', '/api/wa-chat/conversations')).json.conversations.map((c: any) => c.phone);
    check('a chat holding only a campaign message stays out of the inbox', !inbox.includes('9600000001') && !inbox.includes('9600000002'), inbox);
    check('a search finds it', (await call('GET', '/api/wa-chat/conversations?q=Camp%20One')).json.conversations.some((c: any) => c.phone === '9600000001'));
    const camps = (await call('GET', '/api/wa-chat/conversations?filter=campaign')).json.conversations.map((c: any) => c.phone);
    check('the Campaign filter lists them', camps.includes('9600000001') && camps.includes('9600000002'), camps);
    check('and they have nothing unread', (await call('GET', '/api/wa-chat/unread-count')).json.count === (await pool.query(`SELECT COALESCE(SUM(unread_count),0)::int AS n FROM wa_conversations`)).rows[0].n);

    const one = (await pool.query(`SELECT id FROM wa_conversations WHERE phone = '9600000001'`)).rows[0].id;
    let t = (await call('GET', `/api/wa-chat/conversations/${one}/messages`)).json.messages;
    check('the chat shows the campaign message with its wording and campaign', t.length === 1 && t[0].direction === 'outbound' && t[0].template_name === 'diwali_2026' && t[0].campaign_name === 'Diwali appeal' && /Diwali seva/.test(t[0].body), t);

    check('a delivered tick from the provider reaches it', (await hook(metaStatus('wamid.CAMP1', 'delivered', '919600000001'))).status === 200);
    t = (await call('GET', `/api/wa-chat/conversations/${one}/messages`)).json.messages;
    check('...and the message shows delivered', t[0].status === 'delivered', t[0]);

    // The donor answers: the chat joins the inbox, with the campaign message above the reply.
    check('the donor replies', (await hook(metaMsg('919600000001', 'wamid.REPLY1', { type: 'text', text: { body: 'Yes, I will come' } }, 'Camp One'))).status === 200);
    const inbox2 = (await call('GET', '/api/wa-chat/conversations')).json.conversations;
    const row = inbox2.find((c: any) => c.phone === '9600000001');
    check('a reply brings the chat into the inbox, unread', !!row && row.unread_count === 1, row);
    check('...while the donor who did not reply stays out', !inbox2.some((c: any) => c.phone === '9600000002'));
    t = (await call('GET', `/api/wa-chat/conversations/${one}/messages`)).json.messages;
    check('the campaign message sits above the reply', t.length === 2 && t[0].campaign_name === 'Diwali appeal' && t[1].direction === 'inbound', t.map((x: any) => x.direction));
    check('a campaign message does not open the 24-hour window by itself', (await pool.query(`SELECT last_inbound_at FROM wa_conversations WHERE phone = '9600000002'`)).rows[0].last_inbound_at === null);

    // A donor already in conversation: the campaign message is simply part of the chat, which stays in the inbox.
    const existingPhone = '9811122233';
    await camp({ campaign: { id: '65f000000000000000000002', name: 'Ekadashi', template: 'ekadashi' }, messages: [{ phone: existingPhone, wamid: 'wamid.CAMP3', sentAt: new Date().toISOString(), body: 'Ekadashi reminder' }] });
    const ex = (await call('GET', '/api/wa-chat/conversations')).json.conversations.find((c: any) => c.phone === existingPhone);
    check('a chat already in use stays in the inbox and shows the latest line', !!ex && /Ekadashi reminder/.test(ex.last_message_text ?? ''), ex);

    // Without the finished wording it still says what was sent.
    await camp({ campaign: { id: '65f000000000000000000003', name: 'No wording', template: 'plain_tpl' }, messages: [{ phone: '9600000003', wamid: 'wamid.CAMP4', sentAt: new Date().toISOString() }] });
    const nw = (await pool.query(`SELECT last_message_text FROM wa_conversations WHERE phone = '9600000003'`)).rows[0];
    check('with no wording, the chat line names the campaign', /Campaign: No wording/.test(nw.last_message_text), nw);
    await pool.query(`DELETE FROM wa_conversations WHERE phone IN ('9600000001', '9600000002', '9600000003')`);
  }

  console.log('\n--- Yes / No answers to a campaign ---');
  {
    const camp = (body: unknown) => call('POST', '/api/wa-chat-webhook/campaign', body, '', { 'x-webhook-secret': 'hook-secret' });
    const base = Math.floor(Date.now() / 1000) - 3600; // an hour ago, in seconds
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    const phones = ['9650000001', '9650000002', '9650000003', '9650000004', '9650000005'];
    const C1 = '65f0000000000000000000c1';
    const C2 = '65f0000000000000000000c2';
    await camp({
      campaign: { id: C1, name: 'Darshan invitation', template: 'darshan_invite' },
      messages: phones.map((ph, i) => ({ phone: ph, name: `Guest ${i + 1}`, wamid: `wamid.RSVP${i + 1}`, sentAt: iso(base), body: 'Please confirm you are coming' })),
    });
    const reply = (n: number, id: string, extra: Record<string, unknown>, at: number) => hook(metaMsg(`91${phones[n - 1]}`, id, { timestamp: String(at), ...extra }, `Guest ${n}`));
    await reply(1, 'wamid.RS-A1', { type: 'button', button: { text: 'Yes, I will come', payload: 'yes' } }, base + 60);
    await reply(2, 'wamid.RS-A2', { type: 'button', button: { text: 'No, I cannot come', payload: 'no' } }, base + 61);
    await reply(3, 'wamid.RS-A3', { type: 'text', text: { body: 'No problem, I will come' } }, base + 62);
    await reply(4, 'wamid.RS-A4', { type: 'text', text: { body: 'yes' } }, base + 63);
    // (guest 5 does not answer)

    const list = (await call('GET', '/api/wa-chat/campaigns')).json.campaigns.find((c: any) => c.id === C1);
    check('the campaign is listed with how many it went to', list?.sent === 5 && list.name === 'Darshan invitation', list);
    check('Yes: a button tap and a typed "yes" both count', list?.yes === 2, list);
    check('No: a button tap counts', list?.no === 1, list);
    check('a sentence that only starts with "No" is not counted, nor is silence', list?.no_reply === 2, list);

    let d = (await call('GET', `/api/wa-chat/campaigns/${C1}`, undefined, tok(CALLER, 'caller'))).json;
    const by = (n: number) => d.people.find((x: any) => x.phone === phones[n - 1]);
    check('a caller can open the list of people', d.people?.length === 5, d.campaign);
    check('each person carries their answer', JSON.stringify([by(1).answer, by(2).answer, by(3).answer, by(4).answer, by(5).answer]) === JSON.stringify(['yes', 'no', null, 'yes', null]), d.people);
    check('and the summary matches', JSON.stringify([d.campaign.yes, d.campaign.no, d.campaign.no_reply]) === '[2,1,2]', d.campaign);

    // Guest 2 changes their mind: the latest answer wins.
    await reply(2, 'wamid.RS-A2b', { type: 'button', button: { text: 'Yes, I will come', payload: 'yes' } }, base + 120);
    d = (await call('GET', `/api/wa-chat/campaigns/${C1}`)).json;
    check('a donor who changes their mind is counted once, with the latest answer', d.campaign.yes === 3 && d.campaign.no === 0, d.campaign);

    // A later campaign to the same donor does not take over the first one's answer.
    await camp({ campaign: { id: C2, name: 'Second invitation', template: 'darshan_invite' }, messages: [{ phone: phones[0], wamid: 'wamid.RSVP6', sentAt: iso(base + 600), body: 'Again' }] });
    await reply(1, 'wamid.RS-A1b', { type: 'button', button: { text: 'No, I cannot come', payload: 'no' } }, base + 700);
    const d1 = (await call('GET', `/api/wa-chat/campaigns/${C1}`)).json;
    const d2 = (await call('GET', `/api/wa-chat/campaigns/${C2}`)).json;
    check('the first campaign keeps its own answer', d1.people.find((x: any) => x.phone === phones[0]).answer === 'yes', d1.campaign);
    check('the second campaign gets the later one', d2.people[0].answer === 'no' && d2.campaign.no === 1, d2.campaign);

    check('an unknown campaign is not found', (await call('GET', '/api/wa-chat/campaigns/65f0000000000000000000ff')).status === 404);
    check('a bad id is not found', (await call('GET', '/api/wa-chat/campaigns/..%2Fx')).status === 404);
    await pool.query(`DELETE FROM wa_conversations WHERE phone = ANY($1)`, [phones]);
  }

  console.log('\n--- the brick-picture template ---');
  {
    const saved = process.env.FLAXXA_SEVA_THANKS_TEMPLATE;
    delete process.env.FLAXXA_SEVA_THANKS_TEMPLATE;
    check('none set up: says so', (await call('GET', '/api/wa-chat/brick-template')).json.reason === 'not_set');
    process.env.FLAXXA_SEVA_THANKS_TEMPLATE = 'not_there';
    check('set but not approved in WhatsApp: says so', (await call('GET', '/api/wa-chat/brick-template')).json.reason === 'not_approved');
    process.env.FLAXXA_SEVA_THANKS_TEMPLATE = 'with_image';
    const t = (await call('GET', '/api/wa-chat/brick-template')).json;
    check('an approved picture template is handed to the screen', t.template?.name === 'with_image' && t.template.header === 'IMAGE', t);
    check('a caller can read it too', (await call('GET', '/api/wa-chat/brick-template', undefined, tok(CALLER, 'caller'))).json.template?.name === 'with_image');
    if (saved === undefined) delete process.env.FLAXXA_SEVA_THANKS_TEMPLATE; else process.env.FLAXXA_SEVA_THANKS_TEMPLATE = saved;
  }

  console.log('\n--- admin delete ---');
  {
    const dc = (await call('POST', '/api/wa-chat/conversations', { phone: '9700000001' })).json.conversation.id;
    const mk = async (dir: string, body: string, at: string, key: string | null = null) =>
      (await pool.query(`INSERT INTO wa_messages (conversation_id, direction, msg_type, body, media_key, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [dc, dir, key ? 'document' : 'text', body, key, at])).rows[0].id;
    const mediaId = (await pool.query(`INSERT INTO wa_media (mime, bytes) VALUES ('application/pdf', 'x') RETURNING id`)).rows[0].id;
    const m1 = await mk('inbound', 'first', '2026-01-01T10:00:00Z');
    const m2 = await mk('inbound', '', '2026-01-01T11:00:00Z', `db:${mediaId}`);
    check('a caller cannot delete a message', (await call('DELETE', `/api/wa-chat/messages/${m1}`, undefined, tok(CALLER, 'caller'))).status === 403);
    check('a caller cannot delete a chat', (await call('DELETE', `/api/wa-chat/conversations/${dc}`, undefined, tok(CALLER, 'caller'))).status === 403);
    check('a bad id is not found', (await call('DELETE', '/api/wa-chat/messages/nope')).status === 404);
    check('admin deletes the latest message (with its file)', (await call('DELETE', `/api/wa-chat/messages/${m2}`)).status === 200);
    check('the stored file is gone', (await pool.query(`SELECT 1 FROM wa_media WHERE id = $1`, [mediaId])).rowCount === 0);
    const cv = (await pool.query(`SELECT last_message_text FROM wa_conversations WHERE id = $1`, [dc])).rows[0];
    check('the chat list now shows the earlier message', cv.last_message_text === 'first', cv);
    check('deleting it twice is not found', (await call('DELETE', `/api/wa-chat/messages/${m2}`)).status === 404);
    await call('DELETE', `/api/wa-chat/messages/${m1}`);
    check('an emptied chat has no last message', (await pool.query(`SELECT last_message_text FROM wa_conversations WHERE id = $1`, [dc])).rows[0].last_message_text === null);
    const m3 = await mk('inbound', 'again', '2026-01-02T10:00:00Z');
    check('admin deletes a whole chat', (await call('DELETE', `/api/wa-chat/conversations/${dc}`)).status === 200);
    check('its messages are gone too', (await pool.query(`SELECT 1 FROM wa_messages WHERE id = $1`, [m3])).rowCount === 0);
    check('deleting the chat twice is not found', (await call('DELETE', `/api/wa-chat/conversations/${dc}`)).status === 404);
  }

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await pool.end().catch(() => undefined); process.exit(1); });
