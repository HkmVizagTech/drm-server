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
import { FOLLOW_UP_LISTED } from '../src/routes/crmLists';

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
  await pool.query(`TRUNCATE donor_care_calls, lead_reminders, lead_activities, leads, wa_messages, wa_conversations, donations, people, users RESTART IDENTITY CASCADE`);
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
    pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, source_page, created_at) VALUES ($1, $2, 'one-time', 'general', 'upi', 'website', $4, $5, NOW() - make_interval(days => $3))`, [who, amount, daysAgo, who === A ? 'annadan' : 'hkmv', who === A ? '/' : 'Ekadashi/']);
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

  console.log('\n--- calls: logged exactly like the calling screen ---');
  r = await call('POST', `/api/donor-care/held/${D}/call`, { disposition: 'maybe', run }, caller);
  check('an unknown call result is refused', r.status === 400, r);
  r = await call('POST', `/api/donor-care/held/${D}/call`, { disposition: 'donor_care_answered', run }, caller);
  check('an inactive (hidden) call result is refused', r.status === 400, r);
  r = await call('POST', `/api/donor-care/held/${D}/call`, { disposition: 'no_answer', run }, caller);
  check('no answer is saved', r.status === 200 && r.body.outcome === 'no_answer', r);
  r = await call('GET', '/api/donor-care/held', undefined, caller);
  check('and he stays to call, with the attempt and the result shown', r.body.rows[0]?.outcome === 'no_answer' && r.body.rows[0].no_answers === 1 && r.body.rows[0].called_by_name === 'Caller' && r.body.rows[0].disposition_label === 'No answer', r.body.rows);
  const back = '2099-01-01T04:30:00.000Z'; // 10am IST
  r = await call('POST', `/api/donor-care/held/${D}/call`, { disposition: 'call_back', next_follow_up_at: back, note: 'after 6pm', run }, caller);
  check('call back later with a day', r.status === 200 && r.body.outcome === 'call_later' && r.body.follow_up_on === '2099-01-01', r.body);
  r = await call('GET', '/api/donor-care/held?tab=later', undefined, caller);
  check('moves him to Call later, with the day', r.body.counts.later === 1 && r.body.rows[0]?.follow_up_on === '2099-01-01' && r.body.rows[0].note === 'after 6pm', r.body);
  const fu = await pool.query(
    `SELECT l.next_follow_up_at, l.follow_up_auto FROM leads l WHERE l.phone = '9000000014' AND l.next_follow_up_at IS NOT NULL AND ${FOLLOW_UP_LISTED}`
  );
  check('and he is on the Follow-ups page for that day', fu.rowCount === 1 && new Date(fu.rows[0].next_follow_up_at).toISOString() === back, fu.rows);
  r = await call('GET', '/api/donor-care/stopped', undefined, caller);
  check('a held-back call does not touch the stopped list', r.body.rows.find((x: any) => x.name === 'Dev')?.outcome === null, r.body.rows);

  r = await call('POST', `/api/donor-care/stopped/${A}/call`, {
    disposition: 'will_donate', note: 'Rs 2,000 on Sunday',
    reminder: { occasion: 'Sunday', due_at: '2099-02-01T05:30:00.000Z', expected_amount: 2000, lead_times: [60] },
  }, admin);
  check('will donate, with a promise', r.status === 200 && r.body.outcome === 'will_give', r.body);
  r = await call('GET', '/api/donor-care/stopped?tab=done', undefined, admin);
  check('moves Asha to Done', r.body.counts.done === 1 && r.body.rows[0]?.name === 'Asha', r.body);
  const promise = await pool.query(`SELECT r.status, r.expected_amount::float8 AS amount FROM lead_reminders r JOIN leads l ON l.id = r.lead_id WHERE l.phone = '9000000011'`);
  check('and the promise is on the reminders, as from the calling screen', promise.rowCount === 1 && promise.rows[0].status === 'open' && promise.rows[0].amount === 2000, promise.rows);

  r = await call('POST', `/api/donor-care/stopped/00000000-0000-0000-0000-000000000000/call`, { disposition: 'no_answer' }, admin);
  check('an unknown donor is refused', r.status === 400 || r.status === 404, r);

  console.log('\n--- the call log (Team activity) ---');
  const logged = await pool.query(
    `SELECT a.user_id, a.disposition, a.direction, a.note, l.status, l.phone FROM lead_activities a JOIN leads l ON l.id = a.lead_id
      WHERE a.kind = 'call' ORDER BY a.occurred_at`
  );
  check('every saved call is in the call log, for the caller who made it', logged.rowCount === 3 && logged.rows.slice(0, 2).every((x) => x.user_id === CALLER) && logged.rows[2].user_id === ADMIN, logged.rows);
  check('with the ordinary call results', logged.rows.map((x) => x.disposition).join(',') === 'no_answer,call_back,will_donate', logged.rows);
  check('as outbound calls, with what was said', logged.rows.every((x) => x.direction === 'outbound') && /after 6pm/.test(logged.rows[1].note ?? ''), logged.rows);
  r = await call('POST', `/api/donor-care/stopped/${B}/call-start`, {}, caller);
  const made = (await pool.query(`SELECT status, assigned_to, tags FROM leads WHERE phone = '9000000012'`)).rows[0];
  check('Call on a donor with no lead makes a closed one, the caller\'s', made?.status === 'donor_care' && made.assigned_to === CALLER && made.tags.includes('donor_care'), made);
  r = await call('POST', `/api/donor-care/stopped/${B}/lead`, {}, caller);
  check('the lead id for Send link / Send QR', typeof r.body.lead_id === 'string', r.body);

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
  r = await call('POST', `/api/donor-care/gave_once/${G}/call`, { disposition: 'interested' }, caller);
  r = await call('GET', '/api/donor-care/gave_once?tab=done', undefined, admin);
  check('saving clears it', r.body.rows[0]?.calling_by === null && r.body.rows[0]?.outcome === 'will_give', r.body.rows);

  console.log('\n--- where the last gift came from ---');
  r = await call('GET', '/api/donor-care/stopped?tab=to_call', undefined, admin);
  const dev = r.body.rows.find((x: any) => x.name === 'Dev');
  check('the last gift\'s site and page, the page in one spelling', dev?.last_site === 'hkmv' && dev?.last_page === '/ekadashi', dev);
  check('the filter options cover the list', r.body.sources.some((x: any) => x.site === 'annadan' && x.page === null) && r.body.sources.some((x: any) => x.site === 'hkmv' && x.page === '/ekadashi'), r.body.sources);
  r = await call('GET', '/api/donor-care/stopped?tab=done&site=annadan', undefined, admin);
  check('site filter: only Asha (annadan), and the counts follow it', r.body.rows.length === 1 && r.body.rows[0].name === 'Asha' && r.body.counts.to_call === 0, r.body);
  r = await call('GET', '/api/donor-care/stopped?site=hkmv&page=%2Fekadashi', undefined, admin);
  check('page filter: only Dev', r.body.rows.length === 1 && r.body.rows[0].name === 'Dev', r.body.rows);
  // Two more who stopped, whose last gift came through the /donations pages: left out of Donor care.
  const J = await p('Janaki', '9000000020'), K = await p('Kamal', '9000000021');
  for (const [who, page] of [[J, '/Donations/'], [K, 'donations/janmashtami2']] as const) {
    await pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, source_page, created_at) VALUES ($1, 400, 'one-time', 'general', 'upi', 'website', 'hkmv', $2, NOW() - INTERVAL '150 days'), ($1, 400, 'one-time', 'general', 'upi', 'website', 'hkmv', $2, NOW() - INTERVAL '100 days')`, [who, page]);
  }
  // Mohan gave once on /donations, then last on /ekadashi: still left out - once through /donations is enough.
  const M = await p('Mohan', '9000000022');
  await pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, source_page, created_at) VALUES ($1, 400, 'one-time', 'general', 'upi', 'website', 'hkmv', '/donations', NOW() - INTERVAL '150 days'), ($1, 400, 'one-time', 'general', 'upi', 'website', 'hkmv', '/ekadashi', NOW() - INTERVAL '100 days')`, [M]);
  r = await call('GET', '/api/donor-care/stopped', undefined, admin);
  check('a donor who gave even once on /donations is not listed, whatever their last gift', !r.body.rows.some((x: any) => x.name === 'Mohan'), r.body.rows.map((x: any) => x.name));
  check('donors from /donations and /donations/* are not listed', !r.body.rows.some((x: any) => x.name === 'Janaki' || x.name === 'Kamal') && !r.body.sources.some((x: any) => /^\/donations/.test(x.page ?? '')), r.body);
  r = await call('GET', '/api/donor-care/summary', undefined, admin);
  check('nor counted on the cards', r.body.lists.stopped.to_call === 1, r.body.lists);
  r = await call('GET', "/api/donor-care/stopped?site=x'%3B--", undefined, admin);
  check('a bad site is ignored, not run', r.status === 200, r);

  console.log('\n--- search and download ---');
  r = await call('GET', '/api/donor-care/stopped?q=0014', undefined, admin);
  check('search by the last digits', r.body.rows.length === 1 && r.body.rows[0].name === 'Dev', r.body.rows);
  r = await call('GET', '/api/donor-care/stopped?q=%25', undefined, admin);
  check('a % in the search matches nothing rather than everything', r.body.rows.length === 0, r.body.rows);
  r = await call('GET', `/api/donor-care/held/export.csv?run=${encodeURIComponent(run)}`, undefined, admin);
  check('the download has a header and both donors', typeof r.body === 'string' && r.body.trim().split('\n').length === 3, r.body);

  // What the calls brought in: a gift within 14 days AFTER a connected call, counted once, for the newest call.
  await pool.query(`TRUNCATE donor_care_calls, donations RESTART IDENTITY CASCADE`);
  const X: Record<string, string> = {};
  for (const [k, ph] of [['x1', '9000000101'], ['x2', '9000000102'], ['x3', '9000000103'], ['x4', '9000000104'], ['x5', '9000000105']]) X[k] = await p(k, ph);
  const callAt = (who: string, outcome: string, daysAgo: number) =>
    pool.query(`INSERT INTO donor_care_calls (person_id, list, outcome, called_by, called_at) VALUES ($1, 'stopped', $2, $3, now() - ($4 || ' days')::interval)`, [X[who], outcome, CALLER, String(daysAgo)]);
  const gift = (who: string, amount: number, daysAgo: number) =>
    pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, created_at) VALUES ($1, $2, 'one-time', 'x', 'upi', 'website', 'hkmv', now() - ($3 || ' days')::interval)`, [X[who], amount, String(daysAgo)]);
  await callAt('x1', 'spoke', 10); await gift('x1', 1000, 3);          // gave 7 days after: counts
  await callAt('x2', 'spoke', 20); await gift('x2', 500, 3);           // 17 days after: too late
  await callAt('x3', 'no_answer', 10); await gift('x3', 700, 3);       // the call did not connect: left out entirely
  await callAt('x4', 'will_give', 10); await gift('x4', 800, 12);      // the gift was BEFORE the call
  await callAt('x5', 'spoke', 10); await callAt('x5', 'will_give', 5); await gift('x5', 1000, 3); // rung twice: counted once
  r = await call('GET', '/api/donor-care/results?days=30', undefined, admin);
  const T = r.body.totals;
  check('results: 5 connected calls to 4 donors; 2 donors gave 2000 in 2 gifts (no-answer, too late and before-the-call are not counted)',
    r.status === 200 && T.calls === 5 && T.donors_called === 4 && T.donors_gave === 2 && T.amount === 2000 && T.gifts === 2 && r.body.window_days === 14, r.body.totals);
  check('only the calls followed by a gift are listed, and the twice-rung donor is counted for the newer call',
    r.body.rows.length === 2 && r.body.rows.find((x: any) => x.name === 'x5').outcome === 'will_give', r.body.rows);
  check('split by caller and by list', r.body.by_caller[0].name === 'Caller' && r.body.by_caller[0].amount === 2000 && r.body.by_list[0].list === 'stopped' && r.body.by_list[0].donors_gave === 2, { c: r.body.by_caller, l: r.body.by_list });
  r = await call('GET', '/api/donor-care/results?days=30', undefined, devotee);
  check('a devotee login cannot read the results', r.status === 403, r.status);

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
