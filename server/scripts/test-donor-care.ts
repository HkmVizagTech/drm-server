// Donor care: the two lists, the tabs a call moves a donor between, and who may use it.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-donor-care.ts

import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { generateToken } from '../src/middleware/auth';
import donorCareRoutes from '../src/routes/donorCare';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) {
  console.error(`Refusing to run: DATABASE_URL points at "${dbName || '(unset)'}". Use a _test database.`);
  process.exit(1);
}

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 400));
  if (!ok) failures++;
};

async function main() {
  await runMigrations();
  await runMigrations(); // the schema must apply twice
  await pool.query(`TRUNCATE donor_care_calls, lead_activities, leads, wa_messages, wa_conversations, donations, people, users RESTART IDENTITY CASCADE`);
  const ADMIN = '11111111-1111-1111-1111-111111111111', CALLER = '22222222-2222-2222-2222-222222222222', DEV = '33333333-3333-3333-3333-333333333333';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1, 'Admin', 'a@t', 'x', 'admin'), ($2, 'Caller', 'c@t', 'x', 'caller'), ($3, 'Dev', 'd@t', 'x', 'devotee')`, [ADMIN, CALLER, DEV]);
  const admin = generateToken({ userId: ADMIN, role: 'admin' } as never);
  const caller = generateToken({ userId: CALLER, role: 'caller' } as never);
  const devotee = generateToken({ userId: DEV, role: 'devotee' } as never);

  // People: A gave twice in two months long ago (stopped), B gave once (not regular), C gives every month (active),
  // D gave long ago and was held back, E was held back and gave after the campaign, F held back but never gave.
  const p = async (name: string, phone: string) => (await pool.query(`INSERT INTO people (name, phone) VALUES ($1, $2) RETURNING id`, [name, phone])).rows[0].id as string;
  const A = await p('Asha', '9000000011'), B = await p('Bala', '9000000012'), C = await p('Chitra', '9000000013');
  const D = await p('Dev', '+91 90000 00014'), E = await p('Esha', '9000000015'), F = await p('Fani', '9000000016');
  const give = (who: string, amount: number, daysAgo: number) =>
    pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, created_at) VALUES ($1, $2, 'one-time', 'general', 'upi', 'website', NOW() - make_interval(days => $3))`, [who, amount, daysAgo]);
  await give(A, 1000, 150); await give(A, 2000, 100);
  await give(B, 500, 100);
  await give(C, 300, 70); await give(C, 300, 40); await give(C, 300, 10);
  await give(D, 5000, 120); await give(D, 100, 90);
  await give(E, 700, 30); await give(E, 900, 0);
  // One-time donors: Gita 45 days ago (on "gave once"), Hari 20 days ago (too soon), Indu 120 days ago (too old).
  const G = await p('Gita', '9000000017'), H = await p('Hari', '9000000018'), I = await p('Indu', '9000000019');
  await give(G, 2500, 45); await give(H, 800, 20); await give(I, 3000, 120);
  // The campaign: D, E, F held back by Meta; another number delivered.
  const run = 'Test Ekadashi';
  for (const [phone, status, error] of [['9000000014', 'failed', '131049 ecosystem'], ['9000000015', 'failed', '131049'], ['9000000016', 'failed', '131049'], ['9000000013', 'delivered', null]] as const) {
    const c = (await pool.query(`INSERT INTO wa_conversations (phone) VALUES ($1) RETURNING id`, [phone])).rows[0].id;
    await pool.query(`INSERT INTO wa_messages (conversation_id, direction, status, error, campaign_id, campaign_name, created_at) VALUES ($1, 'outbound', $2, $3, 'cmp1', $4, NOW() - INTERVAL '1 hour')`, [c, status, error, run]);
  }

  const app = express();
  app.use(express.json());
  app.use('/api/donor-care', donorCareRoutes);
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
  let r = await call('GET', '/api/donor-care/stopped', undefined, devotee);
  check('a devotee is refused', r.status === 403, r);
  r = await call('GET', '/api/donor-care/stopped');
  check('no sign-in is refused', r.status === 401, r);
  r = await call('GET', '/api/donor-care/nope', undefined, admin);
  check('an unknown list is a 404', r.status === 404, r);

  console.log('\n--- stopped giving ---');
  r = await call('GET', '/api/donor-care/stopped', undefined, caller);
  const names = (r.body.rows ?? []).map((x: any) => x.name);
  check('only regular donors with no gift for 60 days: Asha and Dev', r.status === 200 && names.length === 2 && names.includes('Asha') && names.includes('Dev'), r.body);
  check('biggest giver first', names[0] === 'Dev', names);

  console.log('\n--- gave once ---');
  r = await call('GET', '/api/donor-care/gave_once', undefined, caller);
  check('only a single-month donor 30 to 90 days on: Gita', r.status === 200 && r.body.rows.length === 1 && r.body.rows[0].name === 'Gita', r.body.rows?.map((x: any) => x.name));
  check('with what the gift was for', typeof r.body.rows[0]?.last_purpose === 'string' && r.body.rows[0].last_amount === 2500, r.body.rows[0]);

  console.log('\n--- Meta held back ---');
  r = await call('GET', '/api/donor-care/runs', undefined, caller);
  check('the campaign is listed with 3 held back', r.body.runs?.[0]?.run === run && r.body.runs[0].held === 3, r.body);
  r = await call('GET', '/api/donor-care/held', undefined, caller);
  check('the latest campaign is the default', r.body.run === run, r.body);
  check('Dev is to call (his stored number has +91 and spaces)', r.body.rows.length === 1 && r.body.rows[0].name === 'Dev', r.body.rows);
  check('Esha gave since, so is done; Fani never gave, so is not listed', r.body.counts.done === 1 && r.body.donors === 2, r.body.counts);

  console.log('\n--- calls ---');
  r = await call('POST', `/api/donor-care/held/${D}/call`, { outcome: 'call_later', run }, caller);
  check('a call-back needs a day', r.status === 400, r);
  r = await call('POST', `/api/donor-care/held/${D}/call`, { outcome: 'maybe', run }, caller);
  check('an unknown result is refused', r.status === 400, r);
  r = await call('POST', `/api/donor-care/held/${D}/call`, { outcome: 'no_answer', run }, caller);
  check('no answer is saved', r.status === 200, r);
  r = await call('GET', '/api/donor-care/held', undefined, caller);
  check('and he stays to call, with the attempt shown', r.body.rows[0]?.outcome === 'no_answer' && r.body.rows[0].no_answers === 1 && r.body.rows[0].called_by_name === 'Caller', r.body.rows);
  r = await call('POST', `/api/donor-care/held/${D}/call`, { outcome: 'call_later', follow_up_on: '2099-01-01', note: 'after 6pm', run }, caller);
  r = await call('GET', '/api/donor-care/held?tab=later', undefined, caller);
  check('a call-back moves him to Call later', r.body.counts.later === 1 && r.body.rows[0]?.follow_up_on === '2099-01-01' && r.body.rows[0].note === 'after 6pm', r.body);
  r = await call('GET', '/api/donor-care/stopped', undefined, caller);
  check('a held-back call does not touch the stopped list', r.body.rows.find((x: any) => x.name === 'Dev')?.outcome === null, r.body.rows);
  r = await call('POST', `/api/donor-care/stopped/${A}/call`, { outcome: 'will_give', note: 'Rs 2,000 on Sunday' }, admin);
  r = await call('GET', '/api/donor-care/stopped?tab=done', undefined, admin);
  check('"will give" moves Asha to Done', r.body.counts.done === 1 && r.body.rows[0]?.name === 'Asha', r.body);
  r = await call('POST', `/api/donor-care/stopped/00000000-0000-0000-0000-000000000000/call`, { outcome: 'gave' }, admin);
  check('an unknown donor is a 404', r.status === 404, r);
  const before = (await pool.query(`SELECT COUNT(*)::int n FROM donations`)).rows[0].n;
  check('saving calls created no donation', before === 13, before);

  console.log('\n--- the call log (Team activity) ---');
  const logged = await pool.query(
    `SELECT a.user_id, a.disposition, a.direction, a.note, l.status, l.phone FROM lead_activities a JOIN leads l ON l.id = a.lead_id
      WHERE a.kind = 'call' ORDER BY a.occurred_at`
  );
  check('every saved call is in the call log, for the caller who made it', logged.rowCount === 3 && logged.rows.slice(0, 2).every((x) => x.user_id === CALLER) && logged.rows[2].user_id === ADMIN, logged.rows);
  check('no answer and answered are told apart', logged.rows[0].disposition === 'donor_care_no_answer' && logged.rows[1].disposition === 'donor_care_answered', logged.rows);
  check('as outbound calls, with what was said', logged.rows.every((x) => x.direction === 'outbound') && /after 6pm/.test(logged.rows[1].note), logged.rows);
  check('a donor with no lead got a closed "Donor care" lead', logged.rows.every((x) => x.status === 'donor_care'), logged.rows);
  // A donor who already has a lead keeps it as it was.
  await pool.query(`INSERT INTO leads (phone, name, person_id, status, next_follow_up_at) VALUES ('9000000013', 'Chitra', $1, 'interested', NOW() + INTERVAL '2 days')`, [C]);
  await pool.query(`INSERT INTO donor_care_calls (person_id, list, outcome) VALUES ($1, 'stopped', 'no_answer')`, [C]); // just a row to compare with
  r = await call('POST', `/api/donor-care/stopped/${C}/call-start`, {}, caller);
  check('Call makes sure of the lead', r.body.ok === true, r.body);
  r = await call('POST', `/api/donor-care/stopped/${C}/call`, { outcome: 'no_answer' }, caller);
  const lead = (await pool.query(`SELECT status, next_follow_up_at IS NOT NULL AS has_follow_up, assigned_to FROM leads WHERE phone = '9000000013'`)).rows[0];
  check('an existing lead keeps its status, follow-up and owner', lead.status === 'interested' && lead.has_follow_up && lead.assigned_to === null, lead);
  const mine = (await pool.query(`SELECT COUNT(*)::int n FROM lead_activities a JOIN leads l ON l.id = a.lead_id WHERE l.phone = '9000000013' AND a.kind = 'call' AND a.user_id = $1`, [CALLER])).rows[0].n;
  check('and the call is still in its call log', mine === 1, mine);
  r = await call('POST', `/api/donor-care/stopped/${B}/call-start`, {}, caller);
  const made = (await pool.query(`SELECT status, assigned_to, tags FROM leads WHERE phone = '9000000012'`)).rows[0];
  check('Call on a donor with no lead makes a closed one, the caller\'s', made?.status === 'donor_care' && made.assigned_to === CALLER && made.tags.includes('donor_care'), made);

  console.log('\n--- the cards, the brief, and two callers ---');
  r = await call('GET', '/api/donor-care/summary', undefined, caller);
  check('the summary has every list', r.body.run === run && r.body.lists.stopped.donors === 2 && r.body.lists.gave_once.donors === 1 && r.body.lists.held.donors === 2, r.body);
  r = await call('GET', `/api/donor-care/stopped/${D}/brief`, undefined, caller);
  check('the brief has his gifts, newest first, and his calls', r.status === 200 && r.body.donations.length === 2 && r.body.donations[0].amount === 100 && r.body.calls.length >= 2 && r.body.calls[0].by === 'Caller', r.body);
  r = await call('POST', `/api/donor-care/gave_once/${G}/call-start`, {}, caller);
  r = await call('GET', '/api/donor-care/gave_once', undefined, admin);
  check('another caller sees who is calling', r.body.rows[0]?.calling_by === 'Caller', r.body.rows);
  r = await call('GET', '/api/donor-care/gave_once', undefined, caller);
  check('the caller themself does not', r.body.rows[0]?.calling_by === null, r.body.rows);
  r = await call('POST', `/api/donor-care/gave_once/${G}/call`, { outcome: 'will_give' }, caller);
  r = await call('GET', '/api/donor-care/gave_once?tab=done', undefined, admin);
  check('saving clears it', r.body.rows[0]?.calling_by === null && r.body.rows[0]?.outcome === 'will_give', r.body.rows);

  console.log('\n--- search and download ---');
  r = await call('GET', '/api/donor-care/stopped?q=0014', undefined, admin);
  check('search by the last digits', r.body.rows.length === 1 && r.body.rows[0].name === 'Dev', r.body.rows);
  r = await call('GET', '/api/donor-care/stopped?q=%25', undefined, admin);
  check('a % in the search matches nothing rather than everything', r.body.rows.length === 0, r.body.rows);
  r = await call('GET', `/api/donor-care/held/export.csv?run=${encodeURIComponent(run)}`, undefined, admin);
  check('the download has a header and both donors', typeof r.body === 'string' && r.body.trim().split('\n').length === 3, r.body);

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
