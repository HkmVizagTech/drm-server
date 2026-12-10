// Branches and visits: a devotee checks in and out with their location, one visit at a time; a branch
// admin sees and changes only their own branch; the admin sees all three; nobody else gets in.
//
// Nothing leaves this machine.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-devotee-visits.ts

import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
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
import authRoutes from '../src/routes/auth';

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
  app.use('/api', confineRole('devotee', ['/devotee', '/devotee-team', '/seva-wall/mine', '/auth/me']));
  app.use('/api/devotee/visits', devoteeVisitsRoutes);
  app.use('/api/devotee', devoteeLeadsRoutes);
  app.use('/api/devotee-team', devoteeTeamRoutes);
  app.use('/api/seva-wall', sevaWallRoutes);
  app.use('/api/auth', authRoutes);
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
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tBA, { name: 'New Kak Renamed' });
  check('a branch admin can rename a devotee in their branch', r.status === 200 && r.json.devotee.name === 'New Kak Renamed' && r.json.devotee.branch === 'kakinada', r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tBA, { branch: 'nowhere' });
  check('a transfer needs a real branch', r.status === 400, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tBA, { branch: 'vizag' });
  check('a branch admin can transfer a devotee out to another branch', r.status === 200 && r.json.devotee.branch === 'vizag', r.json);
  r = await call('GET', '/api/devotee-team/devotees', tBA);
  check('...and then no longer sees them', !r.json.devotees.some((d: any) => d.id === newId), r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tBA, { branch: 'kakinada' });
  check('...nor can they pull them back', r.status === 404, r.json);
  r = await call('GET', '/api/devotee-team/branches', tBA);
  check('a branch admin is told every branch name for the transfer list', r.json.all_branches.length === 3 && r.json.branches.length === 1, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${newId}`, tAdmin, { branch: 'kakinada' });
  check('the admin can move a devotee between any branches', r.status === 200 && r.json.devotee.branch === 'kakinada', r.json);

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

  console.log('\n--- a devotee the admin makes admin of a branch keeps the devotee app and gets the branch screen ---');
  const kakDev = (await pool.query(`SELECT id FROM devotees WHERE user_id = $1`, [KAK])).rows[0].id as string;
  r = await call('GET', '/api/devotee-team/overview', tKak);
  check('before: a plain devotee has no branch screen', r.status === 403, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${kakDev}`, tBA, { manages_branch: 'kakinada' });
  check('a branch admin cannot make anyone an admin (nothing to change)', r.status === 400, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${kakDev}`, tAdmin, { manages_branch: 'nowhere' });
  check('the admin must pick a real branch', r.status === 400, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${kakDev}`, tAdmin, { manages_branch: 'kakinada' });
  check('the admin makes the Kakinada devotee admin of Kakinada', r.status === 200 && r.json.devotee.manages_branch === 'kakinada', r.json);
  r = await call('GET', '/api/auth/me', tKak);
  check('their account now says which branch they run', r.json.manages_branch === 'kakinada' && r.json.role === 'devotee', r.json);
  r = await call('GET', '/api/devotee-team/overview?branch=vizag', tKak);
  check('they see Kakinada only, even if they ask for Vizag', r.status === 200 && r.json.devotees.every((d: any) => d.branch === 'kakinada') && r.json.devotees.length >= 1, r.json);
  r = await call('GET', '/api/devotee-team/branches', tKak);
  check('...with the branch locked, and no switches to change', r.json.locked === true && r.json.branches.length === 1, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tKak, { allow_bricks: true });
  check('they cannot switch brick records on', r.status === 403, r.json);
  // The temple's pin (for automatic visits): the admin sets any branch, a branch's own admin sets theirs only.
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tKak, { temple_lat: 16.9891, temple_lng: 82.2475, temple_radius_m: 200 });
  check('a devotee admin sets their own temple location', r.status === 200 && r.json.branch.temple_lat === 16.9891 && r.json.branch.temple_radius_m === 200, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/vizag', tKak, { temple_lat: 1, temple_lng: 1 });
  check('...but not another branch', r.status === 403, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tBA, { temple_lat: 16.99, temple_lng: 82.25 });
  check('a branch admin can move their own temple pin', r.status === 200 && r.json.branch.temple_lat === 16.99, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/vizag', tBA, { temple_lat: 1, temple_lng: 1 });
  check('...and not another branch', r.status === 403, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/vizag', tAdmin, { temple_lat: 17.6868, temple_lng: 83.2185 });
  check('the admin sets any branch', r.status === 200 && r.json.branch.temple_lng === 83.2185, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tAdmin, { temple_lat: 95, temple_lng: 82 });
  check('a pin off the map is refused', r.status === 400, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tAdmin, { temple_radius_m: 10 });
  check('a radius under 50 m is refused', r.status === 400, r.json);
  r = await call('GET', '/api/devotee/visits/geofence', tKak);
  check('the devotee\'s phone is told the circle', r.status === 200 && r.json.enabled === true && r.json.radius_m === 200 && r.json.min_minutes === 10, r.json);
  r = await call('PATCH', '/api/devotee-team/branches/kakinada', tAdmin, { temple_lat: null, temple_lng: null });
  r = await call('GET', '/api/devotee/visits/geofence', tKak);
  check('clearing the pin turns it off', r.json.enabled === false, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tKak, { name: 'X', email: 'xx@y.com', password: 'longenough', branch: 'kakinada' });
  check('they cannot make admins', r.status === 403, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${rajId}`, tKak, { active: false });
  check('they cannot touch another branch’s devotee', r.status === 404, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${kakDev}`, tKak, { branch: 'vizag' });
  check('a devotee-admin cannot transfer themselves', r.status === 400, r.json);
  const colleague = (await pool.query(`INSERT INTO devotees (name, phone, branch) VALUES ('Colleague', '9833333333', 'kakinada') RETURNING id`)).rows[0].id as string;
  r = await call('PATCH', `/api/devotee-team/devotees/${colleague}`, tKak, { branch: 'rajahmundry' });
  check('a devotee-admin can transfer a devotee of their branch to another branch', r.status === 200 && r.json.devotee.branch === 'rajahmundry', r.json);
  r = await call('GET', '/api/devotee/visits', tKak);
  check('and their own devotee app still works', r.status === 200, r.json);
  r = await call('GET', '/api/devotee-team/overview', tViz);
  check('another devotee is still refused', r.status === 403, r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${kakDev}`, tAdmin, { manages_branch: null });
  check('the admin takes it away', r.status === 200 && r.json.devotee.manages_branch === null, r.json);
  r = await call('GET', '/api/devotee-team/overview', tKak);
  check('and the branch screen is closed again at once', r.status === 403, r.json);

  console.log('\n--- a branch admin made by WhatsApp number ---');
  r = await call('POST', '/api/devotee-team/branch-admins', tBA, { name: 'X', phone: '9844444444', branch: 'kakinada' });
  check('a branch admin cannot make admins', r.status === 403, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Kak Boss', phone: '12345', branch: 'kakinada' });
  check('a bad number: 400', r.status === 400, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Kak Boss', phone: '9844444444' });
  check('no branch: 400', r.status === 400, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Kak Boss', phone: '9844444444', branch: 'kakinada' });
  check('the admin adds a Kakinada admin by number: a new devotee who administers Kakinada', r.status === 201 && r.json.admin.branch === 'kakinada' && r.json.admin.manages_branch === 'kakinada' && r.json.existing === false, r.json);
  const bossId = r.json.admin?.id as string;
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Kak Boss', phone: '9844444444', branch: 'rajahmundry' });
  check('the same number again promotes rather than duplicating', r.status === 200 && r.json.existing === true && r.json.admin.manages_branch === 'rajahmundry', r.json);
  r = await call('GET', '/api/devotee-team/branch-admins', tAdmin);
  check('the list has the admins who sign in by number', r.json.devotee_admins.some((d: any) => d.id === bossId), r.json);
  r = await call('PATCH', `/api/devotee-team/devotees/${bossId}`, tAdmin, { manages_branch: null });
  check('the admin can take it away', r.status === 200 && r.json.devotee.manages_branch === null, r.json);
  r = await call('POST', '/api/devotee-team/branch-admins', tAdmin, { name: 'Phone Admin', phone: '9855555555', branch: 'kakinada' });
  const phAdmin = (await pool.query(`SELECT id FROM devotees WHERE phone = '9855555555'`)).rows[0];
  check('they can sign in as a devotee (no e-mail or password involved)', !!phAdmin, r.json);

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
