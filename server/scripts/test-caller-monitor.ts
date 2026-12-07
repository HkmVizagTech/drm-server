// Caller monitor: the phone's call log against what was logged and recorded, and the alerts that come out of it.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-caller-monitor.ts

import '../src/bootTimezone';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import express from 'express';
import http from 'http';
import { generateToken } from '../src/middleware/auth';
import monitorRoutes from '../src/routes/callerMonitor';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error(`Refusing to run on "${dbName}". Use a _test database.`); process.exit(1); }

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 500));
  if (!ok) failures++;
};
const istDay = (offset: number) => new Date(Date.now() + 5.5 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10);

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE recording_listens, phone_calls, app_devices, lead_activities, leads, users RESTART IDENTITY CASCADE`);
  const ADMIN = '11111111-1111-1111-1111-111111111111', A = '22222222-2222-2222-2222-222222222222', B = '33333333-3333-3333-3333-333333333333';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role, active) VALUES ($1,'Admin','a@t','x','admin',true), ($2,'Asha Caller','c1@t','x','caller',true), ($3,'Bala Caller','c2@t','x','caller',true)`, [ADMIN, A, B]);
  const dev = (await pool.query(`INSERT INTO app_devices (install_id, user_id, key_hash, last_sync_at) VALUES ('inst-a', $1, 'k', now() - interval '5 hours') RETURNING id`, [A])).rows[0].id;

  const D = istDay(-2);
  const at = (hhmm: string) => `${D} ${hhmm}:00+05:30`;
  let n = 0;
  const lead = async (phone: string) => (await pool.query(`INSERT INTO leads (phone, name) VALUES ($1, $2) RETURNING id`, [phone, `Donor ${phone}`])).rows[0].id as string;
  const activity = async (leadId: string, time: string, source: string, connected = true) =>
    (await pool.query(`INSERT INTO lead_activities (lead_id, user_id, kind, direction, connected, duration_seconds, source, occurred_at) VALUES ($1,$2,'call','outbound',$3,30,$4,$5) RETURNING id`, [leadId, A, connected, source, time])).rows[0].id as string;
  const call = async (time: string, direction: string, seconds: number, opts: { rec?: string; leadId?: string; activityId?: string } = {}) =>
    (await pool.query(
      `INSERT INTO phone_calls (device_id, user_id, call_key, direction, phone, lead_id, activity_id, started_at, duration_seconds, recording_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [dev, A, `k${++n}`, direction, `9000000${String(100 + n).slice(-3)}`, opts.leadId ?? null, opts.activityId ?? null, time, seconds, opts.rec ?? (seconds >= 30 ? 'uploaded' : 'not_needed')]
    )).rows[0].id as string;

  // 12 dialled: 6 of 5 seconds, 2 of 20, and 4 real conversations; plus 1 received (45s) and 1 missed.
  const shortLeads = [await lead('9000009001'), await lead('9000009002')];
  const a1 = await activity(shortLeads[0], at('11:00'), 'phone_app', true);      // marked answered...
  const a2 = await activity(shortLeads[1], at('11:01'), 'phone_app', true);
  await call(at('11:00'), 'outbound', 5, { activityId: a1, leadId: shortLeads[0] }); // ...but the phone shows 5 seconds
  await call(at('11:01'), 'outbound', 5, { activityId: a2, leadId: shortLeads[1] });
  for (const t of ['11:02', '11:03', '11:04', '11:05']) await call(at(t), 'outbound', 5);
  await call(at('11:06'), 'outbound', 20); await call(at('11:07'), 'outbound', 20);
  const l40 = await lead('9000009003'); const a40 = await activity(l40, at('11:10'), 'phone_app', true);
  const c40 = await call(at('11:10'), 'outbound', 40, { activityId: a40, leadId: l40 });              // answered, 40s, uploaded
  const c60 = await call(at('11:20'), 'outbound', 60);                                                 // uploaded
  await call(at('11:25'), 'outbound', 90, { rec: 'waiting' });                                        // recording never came
  await call(at('11:30'), 'outbound', 120, { rec: 'waiting' });                                       // recording never came
  await call(at('13:00'), 'inbound', 45);                                                              // a donor rang: uploaded, 90 minutes gap
  await call(at('13:30'), 'missed', 0);                                                                // missed: not counted
  await pool.query(`INSERT INTO recording_listens (call_id, user_id) VALUES ($1, $2)`, [c60, ADMIN]);   // an admin listened to this one
  // three calls typed by hand, with no phone call behind them
  for (const t of ['12:00', '12:01', '12:02']) await activity(await lead(`90000091${t.slice(-2)}`), at(t), 'manual');

  const admin = generateToken({ userId: ADMIN, role: 'admin' } as never);
  const caller = generateToken({ userId: A, role: 'caller' } as never);
  const app = express(); app.use(express.json()); app.use('/api/caller-monitor', monitorRoutes);
  const server = app.listen(0); await new Promise((ok) => server.once('listening', ok));
  const port = (server.address() as { port: number }).port;
  const get = (path: string, tok: string) => new Promise<any>((ok, bad) => http.get({ port, path, headers: { authorization: `Bearer ${tok}` } }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(d) })); }).on('error', bad));

  let r = await get(`/api/caller-monitor?from=${D}&to=${D}`, admin);
  const a = r.body.callers.find((x: any) => x.name === 'Asha Caller');
  check('both active callers are listed, even the one with no calls', r.body.callers.map((x: any) => x.name).join() === 'Asha Caller,Bala Caller', r.body.callers.map((x: any) => x.name));
  check('phone: 12 dialled, 1 received, the missed call not counted', a.dialled === 12 && a.received === 1 && a.calls === 13, a);
  check('talked (30s or more): 5, with 355 seconds; 6 calls under 10 seconds', a.talked === 5 && a.talk_seconds === 40 + 60 + 90 + 120 + 45 && a.short_calls === 6, a);
  check('a 90-minute gap is one break', a.idle_gaps >= 1 && a.longest_gap_minutes >= 80, a);
  check('logged: 5 (3 by hand + 2 linked) and 3 by hand with no phone call behind them', a.logged === 6 && a.logged_by_hand === 3, a);
  check('2 calls marked answered while the phone shows 5 seconds', a.claimed_connected_short === 2, a);
  check('dialled but never logged: 12 minus the 3 linked to a log', a.dialled_not_logged === 9, a);
  check('recordings of talked calls: 3 uploaded, 2 missing, 1 listened', a.rec_uploaded === 3 && a.rec_missing === 2 && a.rec_listened === 1, a);
  check('the phone is listed with its last sync', a.devices === 1 && a.last_sync_at, a);
  const text = r.body.alerts.map((x: any) => `${x.name}|${x.severity}|${x.text}`).join('\n');
  check('alert: calls ringing through the list (6 of 12 under 10 seconds)', /Asha Caller\|warn\|6 of 12 calls lasted under 10 seconds/.test(text), text);
  check('alert: calls logged by hand', /Asha Caller\|high\|logged 3 calls by hand/.test(text), text);
  check('alert: answered on the log, but the phone says seconds', /Asha Caller\|high\|marked 2 calls as answered/.test(text), text);
  check('alert: missing recordings (2 of 5)', /Asha Caller\|warn\|2 of 5 conversations have no recording/.test(text), text);
  check('no alert for the caller with nothing to check on a past day', !/Bala Caller/.test(text), text);
  check('the high alerts come before the warnings', r.body.alerts[0].severity === 'high', r.body.alerts.map((x: any) => x.severity));
  check('to listen to first: the call marked answered but 40s, then the other unheard recording', r.body.review.length === 2 && r.body.review[0].why === 'Marked answered, but short' && r.body.review[0].call_id === c40 && r.body.review.every((x: any) => x.call_id !== c60), r.body.review);

  r = await get(`/api/caller-monitor`, admin);
  check('today by default, with no calls yet for the test callers', r.status === 200 && r.body.today === true && r.body.callers.every((x: any) => x.calls === 0), r.body.today);
  r = await get(`/api/caller-monitor?from=${D}&to=${D}`, caller);
  check('a caller cannot open it', r.status === 403, r.status);

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
