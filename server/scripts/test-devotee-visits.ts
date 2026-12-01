// Branches and visits: a devotee checks in and out with their location, one visit at a time; a branch
// admin sees and changes only their own branch; the admin sees all three; nobody else gets in.
//
// Nothing leaves this machine.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-devotee-visits.ts

import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { confineRole, generateToken } from '../src/middleware/auth';
import devoteeVisitsRoutes from '../src/routes/devoteeVisits';
import devoteeTeamRoutes from '../src/routes/devoteeTeam';
import devoteeLeadsRoutes from '../src/routes/devoteeLeads';
import sevaWallRoutes from '../src/routes/sevaWall';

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

const VIZ = '11111111-1111-1111-1111-111111111111';
const KAK = '22222222-2222-2222-2222-222222222222';
const ADMIN = '44444444-4444-4444-4444-444444444444';
const BA_KAK = '55555555-5555-5555-5555-555555555555';
const CALLER = '66666666-6666-6666-6666-666666666666';

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE devotees, devotee_visits, devotee_leads, devotee_lead_activities, devotee_receipts, users RESTART IDENTITY CASCADE`);
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, role, branch) VALUES
       ($1, 'Viz Devotee', 'v@devotee.test', 'x', 'devotee', NULL),
       ($2, 'Kak Devotee', 'k@devotee.test', 'x', 'devotee', NULL),
       ($3, 'Admin', 'admin@test', 'x', 'admin', NULL),
       ($4, 'Kakinada Admin', 'ba@test', 'x', 'branch_admin', 'kakinada'),
       ($5, 'Caller', 'c@test', 'x', 'caller', NULL)`,
    [VIZ, KAK, ADMIN, BA_KAK, CALLER]
  );
  await pool.query(
    `INSERT INTO devotees (name, phone, user_id, branch) VALUES
       ('Viz Devotee', '9000000001', $1, 'vizag'), ('Kak Devotee', '9000000002', $2, 'kakinada')`,
    [VIZ, KAK]
  );
  // Vizag has brick records and receipts; the others start without them.
  await pool.query(`UPDATE branches SET allow_bricks = (code = 'vizag'), allow_receipts = (code = 'vizag')`);
  const tViz = generateToken({ userId: VIZ, role: 'devotee' });
  const tKak = generateToken({ userId: KAK, role: 'devotee' });
  const tAdmin = generateToken({ userId: ADMIN, role: 'admin' });
  const tBA = generateToken({ userId: BA_KAK, role: 'branch_admin' });
  const tCaller = generateToken({ userId: CALLER, role: 'caller' });

  const app = express();
  app.use(express.json());
  app.use('/api', confineRole('branch_admin', ['/devotee-team', '/auth/me', '/auth/change-password']));
  app.use('/api/devotee/visits', devoteeVisitsRoutes);
  app.use('/api/devotee', devoteeLeadsRoutes);
  app.use('/api/devotee-team', devoteeTeamRoutes);
  app.use('/api/seva-wall', sevaWallRoutes);
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const call = async (method: string, path: string, token: string | null, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
  };

  console.log('\n--- check in ---');
  let r = await call('POST', '/api/devotee/visits/check-in', tViz, {});
  check('no location: refused with a plain sentence', r.status === 400 && /location/i.test(r.json.error), r.json);
  r = await call('POST', '/api/devotee/visits/check-in', tViz, { lat: 17.7231, lng: 83.3012, accuracy: 18 });
  check('check in with location: 201', r.status === 201 && r.json.visit.in_lat === 17.7231, r.json);
  r = await call('POST', '/api/devotee/visits/check-in', tViz, { lat: 17.7, lng: 83.3 });
  check('a second check in while one is open: 409', r.status === 409, r.json);
  r = await call('GET', '/api/devotee/visits', tViz);
  check('the open visit comes back, in the devotee’s branch', r.status === 200 && r.json.open && r.json.branch === 'vizag', r.json);

  console.log('\n--- check out ---');
  r = await call('POST', '/api/devotee/visits/check-out', tViz, { lat: 17.73, lng: 83.31, people_met: -2, donations_amount: 0 });
  check('a negative count is refused', r.status === 400, r.json);
  r = await call('POST', '/api/devotee/visits/check-out', tViz, { people_met: 4, donations_amount: 500 });
  check('check out without a location: refused', r.status === 400, r.json);
  r = await call('POST', '/api/devotee/visits/check-out', tViz, { lat: 17.73, lng: 83.31, accuracy: 25, people_met: 12, donations_amount: 3500, progress: 'Met 12 families near RK Beach' });
  check('check out with what was done: 200', r.status === 200 && r.json.visit.people_met === 12 && r.json.visit.donations_amount === 3500 && r.json.visit.checked_out_at, r.json);
  r = await call('POST', '/api/devotee/visits/check-out', tViz, { lat: 17.73, lng: 83.31, people_met: 1, donations_amount: 0 });
  check('checking out when not checked in: 409', r.status === 409, r.json);
  r = await call('GET', '/api/devotee/visits', tViz);
  check('today adds up', r.json.today.visits === 1 && r.json.today.people_met === 12 && r.json.today.donations_amount === 3500 && r.json.open === null, r.json);

  await call('POST', '/api/devotee/visits/check-in', tKak, { lat: 16.9891, lng: 82.2475 });

  console.log('\n--- the admin sees all branches ---');
  r = await call('GET', '/api/devotee-team/overview', tAdmin);
  check('admin: both devotees', r.status === 200 && r.json.devotees.length === 2, r.json);
  check('admin: totals — 1 checked in now, 12 met, 3500 collected', r.json.totals.checked_in_now === 1 && r.json.totals.people_met === 12 && r.json.totals.donations === 3500, r.json.totals);
  r = await call('GET', '/api/devotee-team/overview?branch=vizag', tAdmin);
  check('admin: can pick one branch', r.json.devotees.length === 1 && r.json.devotees[0].branch === 'vizag', r.json);

  console.log('\n--- a branch admin sees only their branch ---');
  r = await call('GET', '/api/devotee-team/overview?branch=vizag', tBA);
  check('Kakinada admin asking for Vizag still gets only Kakinada', r.status === 200 && r.json.devotees.length === 1 && r.json.devotees[0].branch === 'kakinada', r.json);
  r = await call('GET', '/api/devotee-team/visits', tBA);
  check('visits: only Kakinada’s', r.json.visits.length === 1 && r.json.visits[0].branch === 'kakinada' && r.json.visits[0].in_lat === 16.9891, r.json);
  r = await call('GET', '/api/devotee-team/devotees', tBA);
  check('devotee list: only Kakinada’s', r.json.devotees.length === 1 && r.json.devotees[0].name === 'Kak Devotee', r.json);
  r = await call('GET', '/api/devotee-team/branches', tBA);
  check('branches: just their own, locked', r.json.branches.length === 1 && r.json.locked === true, r.json);

  console.log('\n--- adding and moving devotees ---');
  r = await call('POST', '/api/devotee-team/devotees', tBA, { name: 'New Kak', phone: '9811111111', branch: 'vizag' });
  check('branch admin adds a devotee: lands in their own branch whatever was sent', r.status === 201 && r.json.devotee.branch === 'kakinada', r.json);
  const newId = r.json.devotee?.id as string;
  r = await call('POST', '/api/devotee-team/devotees', tBA, { name: 'Dup', phone: '9811111111' });
  check('same number twice: 409', r.status === 409, r.json);
  r = await call('POST', '/api/devotee-team/devotees', tBA, { name: 'Bad', phone: '12345' });
  check('a bad number: 400', r.status === 400, r.json);
  r = await call('POST', '/api/devotee-team/devotees', tAdmin, { name: 'Raj One', phone: '9822222222', branch: 'rajahmundry' });
  check('admin adds a Rajahmundry devotee', r.status === 201 && r.json.devotee.branch === 'rajahmundry', r.json);
  const rajId = r.json.devotee?.id as string;
  r = await call('PATCH', `/api/devotee-team/devotees/${rajId}`, tBA, { active: false });
  check('Kakinada admin cannot touch a Rajahmundry devotee', r.status === 404, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tBA, { branch: 'vizag', name: 'New Kak Renamed' });
  const kept = (await pool.query(`SELECT name, branch FROM devotees WHERE id = $1`, [newId])).rows[0];
  check('a branch admin can rename but not move a devotee', r.status === 200 && kept.name === 'New Kak Renamed' && kept.branch === 'kakinada', kept);
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tAdmin, { branch: 'vizag' });
  check('the admin can move a devotee between branches', r.status === 200 && r.json.devotee.branch === 'vizag', r.json);

  console.log('\n--- branch admins (admin only) ---');
  r = await call('POST', '/api/devotee-team/branch-admins', tBA, { name: 'X', email: 'x@y.com', password: 'longenough', branch: 'kakinada' });
  check('a branch admin cannot make admins', r.status === 403, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Raj Admin', email: 'raj@y.com', password: 'longenough', branch: 'rajahmundry' });
  check('admin makes a Rajahmundry admin', r.status === 201 && r.json.admin.branch === 'rajahmundry', r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Raj Admin', email: 'raj@y.com', password: 'longenough', branch: 'rajahmundry' });
  check('same e-mail twice: 409', r.status === 409, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Short', email: 's@y.com', password: 'short', branch: 'vizag' });
  check('a short password: 400', r.status === 400, r.json);

  console.log('\n--- brick records and receipts: on for Vizag, off elsewhere, the admin decides ---');
  r = await call('GET', '/api/devotee/config', tViz);
  check('a Vizag devotee is told both are on', r.json.features?.bricks === true && r.json.features?.receipts === true, r.json);
  r = await call('GET', '/api/devotee/config', tKak);
  check('a Kakinada devotee is told both are off', r.json.features?.bricks === false && r.json.features?.receipts === false, r.json);
  r = await call('GET', '/api/devotee/receipts', tViz);
  check('Vizag devotee can open receipts', r.status === 200, r.json);
  r = await call('GET', '/api/devotee/receipts', tKak);
  check('Kakinada devotee cannot open receipts', r.status === 403 && /not switched on/.test(r.json.error), r.json);
  r = await call('POST', '/api/devotee/receipts', tKak, { donor_name: 'X', donor_mobile: '9811111111', amount: 100 });
  check('...or raise one', r.status === 403, r.json);
  r = await call('GET', '/api/seva-wall/mine', tViz);
  check('Vizag devotee can open their brick records', r.status === 200, r.json);
  r = await call('GET', '/api/seva-wall/mine', tKak);
  check('Kakinada devotee cannot open brick records', r.status === 403, r.json);
  r = await call('POST', '/api/seva-wall/devotee-record', tKak, { honoree_name: 'A', receipt_number: 'R1' });
  check('...or add one', r.status === 403, r.json);

  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tBA, { allow_receipts: true });
  check('a branch admin cannot switch features on', r.status === 403, r.json);
  r = await call('GET', '/api/devotee-team/branches', tAdmin);
  check('the admin sees the switches for all three', r.json.branches.length === 3 && r.json.branches.find((b: any) => b.code === 'vizag').allow_bricks === true && r.json.branches.find((b: any) => b.code === 'kakinada').allow_bricks === false, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tAdmin, { allow_receipts: true });
  check('the admin switches receipts on for Kakinada', r.status === 200 && r.json.branch.allow_receipts === true && r.json.branch.allow_bricks === false, r.json);
  r = await call('GET', '/api/devotee/receipts', tKak);
  check('Kakinada devotee can now open receipts, and still not bricks', r.status === 200, r.json);
  r = await call('GET', '/api/seva-wall/mine', tKak);
  check('bricks stay off for Kakinada', r.status === 403, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tAdmin, { allow_receipts: false });
  r = await call('GET', '/api/devotee/receipts', tKak);
  check('and off again at once', r.status === 403, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/nowhere', tAdmin, { allow_bricks: true });
  check('an unknown branch: 404', r.status === 404, r.json);

  console.log('\n--- nobody else gets in ---');
  r = await call('GET', '/api/devotee-team/overview', tCaller);
  check('a caller is refused', r.status === 403, r.json);
  r = await call('GET', '/api/devotee-team/overview', tViz);
  check('a devotee is refused', r.status === 403 || r.status === 404, r.json);
  r = await call('GET', '/api/devotee-team/overview', null);
  check('no token: 401', r.status === 401, r.json);
  r = await call('GET', '/api/devotee/visits', tAdmin);
  check('an admin has no visits of their own: refused', r.status === 403, r.json);
  r = await call('GET', '/api/devotee/leads', tBA);
  check('a branch admin cannot open the devotee leads (confined)', r.status === 403, r.json);

  srv.close();
  await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
