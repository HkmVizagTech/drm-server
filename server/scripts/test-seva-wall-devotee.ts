// An admin files a brick under a devotee: "Added by <devotee>" for the team, and in that devotee's own portal.
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-seva-wall-devotee.ts
import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
import '../src/bootTimezone';
process.env.SEVA_WALL_FROM = '2026-01-01';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { generateToken, confineRole } from '../src/middleware/auth';
import { runMigrations } from '../src/db/migrate';
import sevaWallRoutes from '../src/routes/sevaWall';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error(`Refusing to run on "${dbName}". Use a _test database.`); process.exit(1); }

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 500));
  if (!ok) failures++;
};

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE crm_links, seva_wall_events, seva_wall_pictures, seva_wall_items, devotees, users RESTART IDENTITY CASCADE`).catch(async () => {
    await pool.query(`TRUNCATE crm_links, seva_wall_items, devotees, users RESTART IDENTITY CASCADE`);
  });
  const ADMIN = '11111111-1111-1111-1111-111111111111', CALLER = '33333333-3333-3333-3333-333333333333', B_CALLER = '55555555-5555-5555-5555-555555555555';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role, active) VALUES ($1,'Admin','a@t','x','admin',true), ($2,'Caller','c@t','x','caller',true), ($3,'Bala Caller','b@t','x','caller',true)`, [ADMIN, CALLER, B_CALLER]);
  // Radha has signed in before (has an account); Govinda never has; Old is not active.
  const radhaUser = (await pool.query(`INSERT INTO users (name, email, password_hash, role) VALUES ('Radha Devi','devotee-9111111111@devotee.drm.local','x','devotee') RETURNING id`)).rows[0].id as string;
  const radha = (await pool.query(`INSERT INTO devotees (name, phone, user_id) VALUES ('Radha Devi','9111111111',$1) RETURNING id`, [radhaUser])).rows[0].id as string;
  const govinda = (await pool.query(`INSERT INTO devotees (name, phone) VALUES ('Govinda Das','9222222222') RETURNING id`)).rows[0].id as string;
  const old = (await pool.query(`INSERT INTO devotees (name, phone, active) VALUES ('Old Devotee','9333333333', false) RETURNING id`)).rows[0].id as string;

  const app = express().use(express.json());
  app.use('/api', confineRole('devotee', ['/seva-wall/devotee-record', '/seva-wall/mine', '/auth/me']));
  app.use('/api/seva-wall', sevaWallRoutes);
  const server = app.listen(0); await new Promise((ok) => server.once('listening', ok));
  const port = (server.address() as any).port;
  const call = (method: string, path: string, tok: string, body?: unknown) => new Promise<any>((ok, bad) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({ port, path, method, headers: { authorization: `Bearer ${tok}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ status: res.statusCode, body: d ? JSON.parse(d) : {} })); });
    req.on('error', bad); if (data) req.write(data); req.end();
  });
  const tok = (id: string, role: string) => generateToken({ userId: id, email: 'x@t', role } as any);
  const admin = tok(ADMIN, 'admin');
  const rec = (n: string, extra: Record<string, unknown> = {}) => ({ donor_name: `Donor ${n}`, phone: `98000000${n}`, amount: 1500, honoree_names: [`Honoree ${n}`], ...extra });

  const opts = await call('GET', '/api/seva-wall/devotee-options', admin);
  check('admin sees the active devotees only', opts.status === 200 && opts.body.devotees.length === 2 && !opts.body.devotees.some((d: any) => d.name === 'Old Devotee'), opts.body);
  check('a caller cannot list them', (await call('GET', '/api/seva-wall/devotee-options', tok(CALLER, 'caller'))).status === 403);

  // add under a devotee who has an account
  const a = await call('POST', '/api/seva-wall', admin, rec('01', { devotee_id: radha }));
  check('added under a devotee', a.status === 201, a.body);
  const row = (await pool.query(`SELECT created_by FROM seva_wall_items WHERE id = $1`, [a.body.ref])).rows[0];
  check('the brick belongs to the devotee account', row.created_by === radhaUser, row);

  // add under a devotee who never signed in: the account is made and linked, and sign-in will reuse it
  const b = await call('POST', '/api/seva-wall', admin, rec('02', { devotee_id: govinda }));
  const gUser = (await pool.query(`SELECT user_id FROM devotees WHERE id = $1`, [govinda])).rows[0].user_id;
  check('a devotee with no account gets one, linked', b.status === 201 && !!gUser, b.body);
  const gRow = (await pool.query(`SELECT created_by FROM seva_wall_items WHERE id = $1`, [b.body.ref])).rows[0];
  check('and the brick is theirs', gRow.created_by === gUser, gRow);

  // no devotee: stays the admin's own
  const c = await call('POST', '/api/seva-wall', admin, rec('03'));
  check('no devotee chosen: stays with the admin', (await pool.query(`SELECT created_by FROM seva_wall_items WHERE id = $1`, [c.body.ref])).rows[0].created_by === ADMIN);

  const bad = await call('POST', '/api/seva-wall', admin, rec('04', { devotee_id: old }));
  check('an inactive devotee is refused', bad.status === 400, bad.body);
  const bad2 = await call('POST', '/api/seva-wall', admin, rec('05', { devotee_id: 'nope' }));
  check('a made-up devotee is refused', bad2.status === 400, bad2.body);
  check('nothing was added by the refused ones', (await pool.query(`SELECT COUNT(*)::int AS n FROM seva_wall_items`)).rows[0].n === 3);

  // the devotee portal
  const mineRadha = await call('GET', '/api/seva-wall/mine', tok(radhaUser, 'devotee'));
  check("Radha's portal shows her brick, and only hers", mineRadha.status === 200 && mineRadha.body.rows?.length === 1 && mineRadha.body.rows[0].honoree_name === 'Honoree 01', mineRadha.body);
  const mineG = await call('GET', '/api/seva-wall/mine', tok(gUser, 'devotee'));
  check("Govinda's portal shows his brick", mineG.status === 200 && mineG.body.rows?.length === 1 && mineG.body.rows[0].honoree_name === 'Honoree 02', mineG.body);

  // the team's list reads "Added by"
  const list = await call('GET', '/api/seva-wall?view=all', admin);
  const items = list.body.rows ?? [];
  const r1 = items.find((x: any) => x.honoree_name === 'Honoree 01');
  check('the team list says who added it', r1?.devotee_name === 'Radha Devi', items.map((x: any) => [x.honoree_name, x.devotee_name]));
  const filtered = await call('GET', `/api/seva-wall?view=all&devotee=${radhaUser}`, admin);
  check('and can be filtered by that devotee', (filtered.body.rows ?? []).length === 1, filtered.body.rows?.length);

  // reassign an existing one, and clear it
  const re = await call('POST', `/api/seva-wall/${c.body.ref}/devotee`, admin, { devotee_id: radha });
  check('an existing brick can be filed under a devotee', re.status === 200 && (await call('GET', '/api/seva-wall/mine', tok(radhaUser, 'devotee'))).body.rows.length === 2, re.body);
  const cl = await call('POST', `/api/seva-wall/${c.body.ref}/devotee`, admin, { devotee_id: null });
  check('and taken back', cl.status === 200 && (await pool.query(`SELECT created_by FROM seva_wall_items WHERE id = $1`, [c.body.ref])).rows[0].created_by === ADMIN, cl.body);
  check('a caller cannot reassign', (await call('POST', `/api/seva-wall/${c.body.ref}/devotee`, tok(CALLER, 'caller'), { devotee_id: radha })).status === 403);

  // a whole sheet for one devotee
  const sheet = { headers: ['Donor name', 'Phone', 'Amount', 'Name to print'], rows: [['Sheet One', '9700000001', '1500', 'Sheet Honoree One'], ['Sheet Two', '9700000002', '1500', 'Sheet Honoree Two']], row_numbers: [2, 3] };
  const dry = await call('POST', '/api/seva-wall/bulk', admin, { ...sheet, dry_run: true, devotee_id: govinda });
  check('dry run writes nothing', dry.status === 200 && (await pool.query(`SELECT COUNT(*)::int AS n FROM seva_wall_items`)).rows[0].n === 3, dry.body);
  const imp = await call('POST', '/api/seva-wall/bulk', admin, { ...sheet, dry_run: false, devotee_id: govinda });
  check('the sheet is filed under the devotee', imp.status === 200 && (await pool.query(`SELECT COUNT(*)::int AS n FROM seva_wall_items WHERE created_by = $1`, [gUser])).rows[0].n === 3, imp.body);
  check('a bad devotee refuses the sheet', (await call('POST', '/api/seva-wall/bulk', admin, { ...sheet, dry_run: true, devotee_id: old })).status === 400);

  // the donation-date filter (a record added by hand with a donation date), and the upload date in each row
  const dated = await call('POST', '/api/seva-wall', admin, rec('06', { donated_on: '2026-03-15' }));
  const inMarch = await call('GET', '/api/seva-wall?view=all&donated_from=2026-03-01&donated_to=2026-03-31', admin);
  check('donated between: only the March brick', dated.status === 201 && (inMarch.body.rows ?? []).length === 1 && inMarch.body.rows[0].honoree_name === 'Honoree 06', inMarch.body.rows?.map((x: any) => x.honoree_name));
  const none = await call('GET', '/api/seva-wall?view=all&donated_from=2025-01-01&donated_to=2025-01-31', admin);
  check('donated in a month with none: empty', (none.body.rows ?? []).length === 0, none.body.rows?.length);
  const fromOnly = await call('GET', '/api/seva-wall?view=all&donated_from=2026-03-16', admin);
  check('one end alone is fine', (fromOnly.body.rows ?? []).every((x: any) => x.honoree_name !== 'Honoree 06') && (fromOnly.body.rows ?? []).length > 0, fromOnly.body.rows?.length);
  const bogus = await call('GET', '/api/seva-wall?view=all&donated_from=not-a-date', admin);
  check('a bad date is ignored, not an error', bogus.status === 200 && (bogus.body.rows ?? []).length > 0, bogus.status);

  // a devotee chooses the priority of the brick they add
  const hi = await call('POST', '/api/seva-wall/devotee-record', tok(radhaUser, 'devotee'), rec('07', { priority: 'high' }));
  const lo = await call('POST', '/api/seva-wall/devotee-record', tok(radhaUser, 'devotee'), rec('08'));
  const badP = await call('POST', '/api/seva-wall/devotee-record', tok(radhaUser, 'devotee'), rec('09', { priority: 'urgent!!' }));
  const pr = async (ref: string) => (await pool.query(`SELECT priority FROM seva_wall_items WHERE id = $1`, [ref])).rows[0]?.priority;
  check('a devotee can add a high-priority brick', hi.status === 201 && (await pr(hi.body.ref)) === 'high', hi.body);
  check('no choice = medium', lo.status === 201 && (await pr(lo.body.ref)) === 'medium', lo.body);
  check('a made-up priority falls back to medium', badP.status === 201 && (await pr(badP.body.ref)) === 'medium', badP.body);

  // the contribution link in the thank-you: the caller's own saved link for that page, the plain page for an admin
  const cl1 = await call('POST', `/api/seva-wall/${a.body.ref}/contribution-link`, tok(CALLER, 'caller'));
  const u1 = cl1.body.url ? new URL(cl1.body.url) : null;
  check("a caller's link is the brick page with a code of their own", cl1.status === 200 && !!u1 && u1.pathname === '/brick-seva-campaign' && u1.searchParams.get('utm_campaign') === 'caller-brick-seva' && u1.searchParams.get('utm_source') === 'call', cl1.body);
  const mine1 = (await pool.query(`SELECT label, utm_campaign, use_count FROM crm_links WHERE owner_user_id = $1`, [CALLER])).rows;
  check('it is saved in the caller\'s own links (My links)', mine1.length === 1 && mine1[0].label === 'Brick seva' && mine1[0].utm_campaign === 'caller-brick-seva', mine1);
  const cl2 = await call('POST', `/api/seva-wall/${a.body.ref}/contribution-link`, tok(CALLER, 'caller'));
  const mine2 = (await pool.query(`SELECT use_count FROM crm_links WHERE owner_user_id = $1`, [CALLER])).rows;
  check('the same link every time, not a new one', cl2.body.url === cl1.body.url && mine2.length === 1 && mine2[0].use_count === 2, [cl1.body.url, cl2.body.url, mine2]);
  const both = await Promise.all([1, 2, 3].map(() => call('POST', `/api/seva-wall/${b.body.ref}/contribution-link`, tok(B_CALLER, 'caller'))));
  check('two clicks at once still make one link', (await pool.query(`SELECT COUNT(*)::int AS n FROM crm_links WHERE owner_user_id = $1`, [B_CALLER])).rows[0].n === 1 && both.every((x) => x.body.url === both[0].body.url), both.map((x) => x.body));
  const cl3 = await call('POST', `/api/seva-wall/${a.body.ref}/contribution-link`, admin);
  check('an admin gets the plain page, no code', cl3.status === 200 && cl3.body.url === 'https://www.harekrishnavizag.org/brick-seva-campaign' && cl3.body.tracked === false, cl3.body);
  check('the admin has no link made for them', (await pool.query(`SELECT COUNT(*)::int AS n FROM crm_links WHERE owner_user_id = $1`, [ADMIN])).rows[0].n === 0);
  check('a devotee cannot ask for it', (await call('POST', `/api/seva-wall/${a.body.ref}/contribution-link`, tok(radhaUser, 'devotee'))).status === 403);
  check('an unknown brick is 404', (await call('POST', '/api/seva-wall/11111111-2222-3333-4444-555555555555/contribution-link', admin)).status === 404);

  // the other devotee cannot see them
  check("one devotee never sees another's bricks", (await call('GET', '/api/seva-wall/mine', tok(radhaUser, 'devotee'))).body.rows.every((x: any) => !/Sheet/.test(x.honoree_name)));

  server.close(); await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
