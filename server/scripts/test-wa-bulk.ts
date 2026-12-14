// Bulk WhatsApp send from DRM: the list is cleaned, a test goes to the office's phones, the whole list is sent and
// every message lands as a campaign message; a run of failures pauses it. WhatsApp itself is faked.
//
//   NODE_ENV=development DATABASE_URL=...drm_test FLAXXA_TOKEN=test npx tsx scripts/test-wa-bulk.ts

import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { generateToken } from '../src/middleware/auth';
import waBulkRoutes from '../src/routes/waBulk';
import { listCampaigns } from '../src/services/waCampaigns';
import { runDueSchedules } from '../src/services/waBulkSend';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) {
  console.error(`Refusing to run: DATABASE_URL points at "${dbName || '(unset)'}". Use a _test database.`);
  process.exit(1);
}
process.env.FLAXXA_TOKEN = 'test';

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 500));
  if (!ok) failures++;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Fake WhatsApp: the template list, and every send accepted unless failAll.
let failAll = false;
let slow = false;
const sentTo: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  if (!u.includes('flaxxa.com')) return realFetch(url, init);
  if (u.includes('/getTemplates')) {
    return new Response(JSON.stringify({ status: 'success', templates: [{
      id: 1, name: 'invite', status: 'APPROVED', language: 'en',
      components: JSON.stringify([{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hare Krishna {{1}}, see you on {{2}} December.' }]),
    }] }));
  }
  // The picture goes either as an upload (form) or as a public link (JSON), depending on the storage.
  const phone = init?.body instanceof FormData ? init.body.get('phone') : JSON.parse(String(init?.body ?? '{}')).phone;
  const n = sentTo.push(String(phone));
  if (failAll) return new Response(JSON.stringify({ status: 'error', message: 'Template paused (132015)' }));
  if (slow) await wait(200); // Flaxxa takes a while to answer each message
  return new Response(JSON.stringify({ status: 'success', message_id: n, message_wamid: `wamid.T${n}` }));
}) as typeof fetch;

async function main() {
  await runMigrations();
  await runMigrations();
  await pool.query(`TRUNCATE wa_bulk_sends, wa_messages, wa_conversations, leads, users RESTART IDENTITY CASCADE`);
  const ADMIN = '11111111-1111-1111-1111-111111111111', CALLER = '22222222-2222-2222-2222-222222222222';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1, 'Admin', 'a@t', 'x', 'admin'), ($2, 'Caller', 'c@t', 'x', 'caller')`, [ADMIN, CALLER]);
  await pool.query(`INSERT INTO wa_conversations (phone, opted_out) VALUES ('9000000003', TRUE)`);
  await pool.query(`INSERT INTO leads (phone, name, status) VALUES ('9000000004', 'DNC', 'dnc')`);
  const admin = generateToken({ userId: ADMIN, role: 'admin' } as never);
  const caller = generateToken({ userId: CALLER, role: 'caller' } as never);

  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/api/wa-bulk', waBulkRoutes);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  const call = (method: string, path: string, body?: unknown, token?: string) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const data = body ? JSON.stringify(body) : '';
      const req = http.request(
        { port, path, method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(token ? { authorization: `Bearer ${token}` } : {}) } },
        (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { let b: any = d; try { b = JSON.parse(d || '{}'); } catch { /* csv */ } resolve({ status: res.statusCode ?? 0, body: b }); }); }
      );
      req.on('error', reject);
      req.end(data);
    });

  console.log('\n--- who may use it ---');
  let r = await call('GET', '/api/wa-bulk', undefined, caller);
  check('a caller cannot', r.status === 403, r);

  console.log('\n--- reading the list ---');
  const csv = 'Donor ID,Name,Mobile Number,Alternate Mobile Number\nD1,Asha,9000000001,\nD2,Bala,,9000000002\n';
  r = await call('POST', '/api/wa-bulk/parse', { base64: Buffer.from(csv).toString('base64'), filename: 'donors.csv' }, admin);
  check('a .csv is read into its columns', r.status === 200 && r.body.sheets[0].headers[2] === 'Mobile Number' && r.body.sheets[0].rows[1][3] === '9000000002', r.body);

  console.log('\n--- making a send ---');
  const pic = { base64: Buffer.from('fake-jpeg').toString('base64'), mime: 'image/jpeg', filename: 'poster.jpg' };
  const people = [
    { phone: '9000000001', name: 'Asha', params: ['Asha', '5th'] },
    { phone: '+91 90000 00001', name: 'Asha again', params: ['Asha', '5th'] },
    { phone: '12345', params: ['X', '5th'] },
    { phone: '9000000003', params: ['Opted out', '5th'] },
    { phone: '9000000004', params: ['DNC', '5th'] },
    { phone: '9000000005', params: ['Missing'] },
    ...Array.from({ length: 50 }, (_, i) => ({ phone: `98000000${String(i).padStart(2, '0')}`, name: `P${i}`, params: [`P${i}`, '5th'] })),
  ];
  r = await call('POST', '/api/wa-bulk', { name: 'Deepotsavam', template: 'invite', language: 'en', recipients: people }, admin);
  check('a picture template needs the picture', r.status === 400 && /image/.test(r.body.error), r.body);
  r = await call('POST', '/api/wa-bulk', { name: 'Deepotsavam', template: 'nope', recipients: people, file: pic }, admin);
  check('an unknown template is refused', r.status === 400, r.body);
  r = await call('POST', '/api/wa-bulk', { name: 'Deepotsavam', template: 'invite', language: 'en', recipients: people, file: pic }, admin);
  check('the list is cleaned', r.status === 201 && r.body.total === 51 && r.body.left_out.duplicate === 1 && r.body.left_out.invalid === 2 && r.body.left_out.opted_out === 1 && r.body.left_out.do_not_call === 1, r.body);
  const id = r.body.id;
  check('nothing is sent yet', sentTo.length === 0, sentTo);

  console.log('\n--- test, then send ---');
  r = await call('POST', `/api/wa-bulk/${id}/test`, { phones: '9111111111, 9222222222' }, admin);
  check('the test goes to the two phones', r.status === 200 && r.body.results.every((x: any) => x.ok) && sentTo.join() === '919111111111,919222222222', { r: r.body, sentTo });
  const testMsg = await pool.query(`SELECT m.body, m.campaign_id FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id WHERE c.phone = '9111111111'`);
  check('and is kept in that chat, filled in, not as part of the campaign', testMsg.rows[0]?.body === 'Hare Krishna Asha, see you on 5th December.' && testMsg.rows[0].campaign_id === null, testMsg.rows);

  r = await call('POST', `/api/wa-bulk/${id}/start`, {}, admin);
  check('start', r.status === 200 && r.body.status === 'sending', r.body);
  for (let i = 0; i < 50; i++) { r = await call('GET', `/api/wa-bulk/${id}`, undefined, admin); if (r.body.status === 'done') break; await wait(100); }
  check('every number is sent and the send finishes', r.body.status === 'done' && r.body.sent === 51 && r.body.failed === 0 && r.body.pending === 0, r.body);
  const camp = await pool.query(`SELECT COUNT(*)::int AS n, COUNT(DISTINCT campaign_run)::int AS runs, MAX(campaign_run) AS run, bool_and(media_key IS NOT NULL) AS pics, MAX(body) FILTER (WHERE wamid IS NOT NULL) AS body FROM wa_messages WHERE campaign_id = (SELECT campaign_id FROM wa_bulk_sends WHERE id = $1)`, [id]);
  check('each message is a campaign message with the picture', camp.rows[0].n === 51 && camp.rows[0].runs === 1 && camp.rows[0].run === 'Deepotsavam' && camp.rows[0].pics, camp.rows);
  const list = await listCampaigns(20);
  check('and the send is on WhatsApp campaigns', list.some((c) => c.name === 'Deepotsavam' && c.sent >= 51), list.map((c) => [c.name, c.sent]));
  r = await call('POST', `/api/wa-bulk/${id}/start`, {}, admin);
  check('a finished send cannot be started again', r.status === 409, r);

  console.log('\n--- speed: many in flight at once ---');
  slow = true;
  const big = Array.from({ length: 300 }, (_, i) => ({ phone: `96000${String(i).padStart(5, '0')}`, params: ['x', '5th'] }));
  r = await call('POST', '/api/wa-bulk', { name: 'Fast', template: 'invite', language: 'en', recipients: big, file: pic }, admin);
  const fast = r.body.id;
  const t0 = Date.now();
  await call('POST', `/api/wa-bulk/${fast}/start`, {}, admin);
  for (let i = 0; i < 200; i++) { r = await call('GET', `/api/wa-bulk/${fast}`, undefined, admin); if (r.body.status === 'done') break; await wait(100); }
  const secs = (Date.now() - t0) / 1000;
  check(`300 messages at 0.2 s each finish in a few seconds, not a minute (${secs.toFixed(1)} s)`, r.body.status === 'done' && r.body.sent === 300 && secs < 15, { secs, b: r.body });
  const kept = await pool.query(`SELECT COUNT(*)::int AS n FROM wa_messages WHERE campaign_id = (SELECT campaign_id FROM wa_bulk_sends WHERE id = $1)`, [fast]);
  check('every one of them is kept in the chats, once', kept.rows[0].n === 300, kept.rows);
  slow = false;

  console.log('\n--- when WhatsApp refuses ---');
  failAll = true;
  const many = Array.from({ length: 200 }, (_, i) => ({ phone: `97000000${String(i).padStart(2, '0')}`, params: ['x', '5th'] }));
  r = await call('POST', '/api/wa-bulk', { name: 'Broken', template: 'invite', language: 'en', recipients: many, file: pic }, admin);
  const bad = r.body.id;
  await call('POST', `/api/wa-bulk/${bad}/start`, {}, admin);
  for (let i = 0; i < 50; i++) { r = await call('GET', `/api/wa-bulk/${bad}`, undefined, admin); if (r.body.status !== 'sending') break; await wait(100); }
  check('a run of failures pauses it, with the reason', r.body.status === 'paused' && r.body.pending > 0 && /132015/.test(r.body.note ?? '') && r.body.errors[0]?.error.includes('132015'), r.body);
  r = await call('GET', `/api/wa-bulk/${bad}/failed.csv`, undefined, admin);
  check('the failed numbers download', typeof r.body === 'string' && r.body.startsWith('Phone,Name,Reason'), r.body);
  r = await call('POST', `/api/wa-bulk/${bad}/cancel`, {}, admin);
  check('it can be stopped for good', r.status === 200 && r.body.status === 'cancelled', r.body);

  failAll = false;
  console.log('\n--- scheduling ---');
  const sch = (await call('POST', '/api/wa-bulk', { name: 'Morning', template: 'invite', language: 'en', recipients: Array.from({ length: 5 }, (_, i) => ({ phone: `96000000${String(i).padStart(2, '0')}`, params: ['x', '5th'] })), file: pic }, admin)).body.id;
  r = await call('POST', `/api/wa-bulk/${sch}/schedule`, { at: new Date(Date.now() - 60000).toISOString() }, admin);
  check('a time in the past is refused', r.status === 400, r.body);
  r = await call('POST', `/api/wa-bulk/${sch}/schedule`, { at: new Date(Date.now() + 3600_000).toISOString() }, admin);
  check('a future time is accepted and nothing is sent', r.status === 200 && r.body.status === 'scheduled' && !!r.body.scheduled_at && r.body.sent === 0, r.body);
  await runDueSchedules();
  r = await call('GET', `/api/wa-bulk/${sch}`, undefined, admin);
  check('it waits until its time', r.body.status === 'scheduled', r.body);
  r = await call('POST', `/api/wa-bulk/${sch}/unschedule`, {}, admin);
  check('it can be taken back to ready', r.body.status === 'ready' && r.body.scheduled_at === null, r.body);
  await call('POST', `/api/wa-bulk/${sch}/schedule`, { at: new Date(Date.now() + 3600_000).toISOString() }, admin);
  await pool.query(`UPDATE wa_bulk_sends SET scheduled_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [sch]);
  await runDueSchedules();
  for (let i = 0; i < 50; i++) { r = await call('GET', `/api/wa-bulk/${sch}`, undefined, admin); if (r.body.status === 'done') break; await wait(100); }
  check('when its time comes it sends by itself', r.body.status === 'done' && r.body.sent === 5, r.body);
  const late = (await call('POST', '/api/wa-bulk', { name: 'Missed', template: 'invite', language: 'en', recipients: [{ phone: '9500000001', params: ['x', '5th'] }], file: pic }, admin)).body.id;
  await call('POST', `/api/wa-bulk/${late}/schedule`, { at: new Date(Date.now() + 3600_000).toISOString() }, admin);
  await pool.query(`UPDATE wa_bulk_sends SET scheduled_at = NOW() - INTERVAL '3 hours' WHERE id = $1`, [late]);
  await runDueSchedules();
  r = await call('GET', `/api/wa-bulk/${late}`, undefined, admin);
  check('one that is hours late is held, not sent', r.body.status === 'ready' && r.body.sent === 0 && /not running/.test(r.body.note ?? ''), r.body);

  console.log('\n--- end time ---');
  const en = (await call('POST', '/api/wa-bulk', { name: 'Ends', template: 'invite', language: 'en', recipients: Array.from({ length: 4 }, (_, i) => ({ phone: `95100000${String(i).padStart(2, '0')}`, params: ['x', '5th'] })), file: pic }, admin)).body.id;
  r = await call('POST', `/api/wa-bulk/${en}/end-time`, { at: new Date(Date.now() - 60000).toISOString() }, admin);
  check('an end time in the past is refused', r.status === 400, r.body);
  r = await call('POST', `/api/wa-bulk/${en}/end-time`, { at: new Date(Date.now() + 3600_000).toISOString() }, admin);
  check('a future end time is saved', r.status === 200 && !!r.body.ends_at, r.body);
  await pool.query(`UPDATE wa_bulk_sends SET ends_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [en]);
  r = await call('POST', `/api/wa-bulk/${en}/start`, {}, admin);
  check('a send past its end time cannot be started', r.status === 409, r.body);
  await runDueSchedules();
  r = await call('GET', `/api/wa-bulk/${en}`, undefined, admin);
  check('it is closed and nothing was sent', r.body.status === 'done' && r.body.sent === 0 && r.body.pending === 4 && /not sent to/.test(r.body.note ?? ''), r.body);

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
