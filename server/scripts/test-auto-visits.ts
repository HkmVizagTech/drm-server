// Automatic check-in / check-out from the temple's circle: a trip out is a visit, a trip under 10
// minutes is not, events are safe to repeat and apply in order, a manual visit is never touched,
// and a trip that never came back is closed at the end of its day.
//
// Nothing leaves this machine.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-auto-visits.ts

import '../src/bootTimezone';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { applyAutoEvent, closeStaleAuto, geofenceFor, MIN_AUTO_MINUTES } from '../src/services/autoVisits';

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

const U = '77777777-7777-7777-7777-777777777777';
const MIN = 60_000;
const HOUR = 60 * MIN;
const gate = { lat: 17.7, lng: 83.3, accuracy: 20 };

async function visits() {
  const r = await pool.query(
    `SELECT auto, no_return, checked_in_at, checked_out_at, in_lat, out_lat FROM devotee_visits ORDER BY checked_in_at`
  );
  return r.rows as { auto: boolean; no_return: boolean; checked_in_at: Date; checked_out_at: Date | null; in_lat: number | null; out_lat: number | null }[];
}

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE devotees, devotee_visits, users RESTART IDENTITY CASCADE`);
  await pool.query(`UPDATE branches SET temple_lat = NULL, temple_lng = NULL, temple_radius_m = 150`);
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1, 'Dev', 'd@devotee.test', 'x', 'devotee')`, [U]);
  await pool.query(`INSERT INTO devotees (name, phone, user_id, branch) VALUES ('Dev', '9000000007', $1, 'vizag')`, [U]);

  console.log('\nBefore the temple is pinned');
  const off = await geofenceFor(U);
  check('geofence is off', off?.enabled === false && off.min_minutes === MIN_AUTO_MINUTES, off);
  const none = await applyAutoEvent(U, { event: 'exit', ...gate });
  check('an exit is ignored', none.ok === false && none.ignored === 'no-temple', none);
  check('and nothing is saved', (await visits()).length === 0);

  await pool.query(`UPDATE branches SET temple_lat = 17.68, temple_lng = 83.21, temple_radius_m = 200 WHERE code = 'vizag'`);
  const on = await geofenceFor(U);
  check('geofence is on, with the circle', on?.enabled === true && on.lat === 17.68 && on.radius_m === 200, on);

  console.log('\nA trip of an hour');
  const t0 = Date.now() - 3 * HOUR;
  const out1 = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 });
  check('leaving starts a visit', out1.ok && out1.action === 'started', out1);
  let v = await visits();
  check('it is automatic, open, with the exit point', v.length === 1 && v[0].auto && v[0].checked_out_at === null && v[0].in_lat === 17.7, v);
  const again = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 + MIN });
  check('a second exit while out does nothing', again.ok === false && again.ignored === 'already-open', again);
  const back1 = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15, at: t0 + HOUR });
  check('coming back is held, not closed', back1.ok && back1.action === 'returning', back1);
  v = await visits();
  check('the visit is still open with the return point', v.length === 1 && v[0].checked_out_at === null && v[0].out_lat === 17.68, v);
  await closeStaleAuto();
  v = await visits();
  check('once ten minutes have stood it closes at the return time', v.length === 1 && v[0].checked_out_at?.getTime() === t0 + HOUR && !v[0].no_return, v);
  const dup = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15, at: t0 + HOUR });
  check('a repeated return does nothing', dup.ok === false && dup.ignored === 'not-open', dup);
  const late = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 });
  check('a late retry of the first exit does not start a visit', late.ok === false && late.ignored === 'old-event', late);
  check('still one visit', (await visits()).length === 1);

  console.log('\nLeaving again');
  const out2 = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 + 90 * MIN });
  check('the next trip is a new visit', out2.ok && out2.action === 'started' && (await visits()).length === 2, out2);

  console.log('\nA trip under ten minutes');
  const short = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15, at: t0 + 90 * MIN + 5 * MIN });
  check('is dropped', short.ok && short.action === 'discarded', short);
  check('and leaves no row', (await visits()).length === 1);
  const edge = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 + 100 * MIN });
  const ten = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15, at: t0 + 100 * MIN + 10 * MIN });
  await closeStaleAuto();
  check('exactly ten minutes counts', edge.ok && ten.ok && ten.action === 'returning' && (await visits()).length === 2, { edge, ten });

  console.log('\nBack, then out again within ten minutes');
  const out3 = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 + 150 * MIN });
  const ret3 = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15, at: t0 + 175 * MIN });
  const again3 = await applyAutoEvent(U, { event: 'exit', ...gate, at: t0 + 177 * MIN });
  check('it is the same trip', out3.ok && ret3.ok && again3.ok && again3.action === 'resumed', again3);
  const open3 = (await visits()).filter((x) => x.checked_out_at === null);
  check('still one open visit, return point cleared', open3.length === 1 && open3[0].out_lat === null, open3);
  const ret4 = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15, at: Date.now() - 2 * MIN });
  await closeStaleAuto();
  check('a return only two minutes old is not closed yet', ret4.ok && (await visits()).some((x) => x.checked_out_at === null));
  await pool.query(`UPDATE devotee_visits SET returning_at = NOW() - interval '11 minutes' WHERE returning_at IS NOT NULL`);
  await closeStaleAuto();
  check('after ten minutes it closes', !(await visits()).some((x) => x.checked_out_at === null));

  console.log('\nA manual visit');
  await pool.query(`INSERT INTO devotee_visits (devotee_id, branch, checked_in_at, in_lat, in_lng) SELECT id, branch, NOW() - interval '5 minutes', 17.7, 83.3 FROM devotees`);
  const blocked = await applyAutoEvent(U, { event: 'exit', ...gate });
  check('an exit does not start a second visit', blocked.ok === false && blocked.ignored === 'already-open', blocked);
  const noEnd = await applyAutoEvent(U, { event: 'enter', lat: 17.68, lng: 83.21, accuracy: 15 });
  check('a return does not end it', noEnd.ok === false && noEnd.ignored === 'not-open', noEnd);
  check('the manual visit is still open', (await visits()).some((x) => !x.auto && x.checked_out_at === null));
  await pool.query(`DELETE FROM devotee_visits WHERE NOT auto`);

  console.log('\nA trip that never came back');
  await pool.query(
    `INSERT INTO devotee_visits (devotee_id, branch, checked_in_at, in_lat, in_lng, auto)
     SELECT id, branch, (date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') - interval '1 day' + interval '17 hours') AT TIME ZONE 'Asia/Kolkata', 17.7, 83.3, TRUE FROM devotees`
  );
  await closeStaleAuto();
  const stale = (await visits()).find((x) => x.no_return);
  check('is closed at the end of its own day', !!stale && stale.checked_out_at !== null && stale.out_lat === null, stale);
  const endIst = stale?.checked_out_at?.toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false });
  check('at 23:59:59 India time', !!endIst && /23:59:59/.test(endIst), endIst);

  console.log('\nOdd input');
  const future = await applyAutoEvent(U, { event: 'exit', ...gate, at: Date.now() + 5 * HOUR });
  check('a time in the future is taken as now', future.ok && future.action === 'started', future);
  const fv = (await visits()).find((x) => x.checked_out_at === null);
  check('and stored as no later than now', !!fv && fv.checked_in_at.getTime() <= Date.now() + 1000, fv);

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed.');
  await pool.end();
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
