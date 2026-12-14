// Places: the Reports "people by location" lists and the top-bar search by city, state, area and pincode.
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-locations.ts
import './_no-live-env';
import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { generateToken } from '../src/middleware/auth';
import reportsRoutes from '../src/routes/reports';
import crmSessionRoutes from '../src/routes/crmSessions';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error('Refusing to run: use a _test database.'); process.exit(1); }
let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => { console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 300)); if (!ok) failures++; };

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE people, users RESTART IDENTITY CASCADE`);
  const U = '33333333-3333-3333-3333-333333333333';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1, 'Admin', 'a@test.local', 'x', 'admin')`, [U]);
  await pool.query(`INSERT INTO people (name, phone, address_city, address_state, address_pincode) VALUES ('Asha', '9000000001', 'Visakhapatnam', 'Andhra Pradesh', '530001'), ('Bala', '9000000002', 'VISAKHAPATNAM', 'ANDHRA PRADESH', '530002')`);
  await pool.query(`INSERT INTO people (name, phone, prasadam_city, prasadam_state, prasadam_pincode, prasadam_area) VALUES ('Chitra', '9000000003', 'Nagercoil', 'Tamilnadu', '629001', 'Vadasery')`);
  await pool.query(`INSERT INTO people (name, phone) VALUES ('Dev', '9000000004')`);
  const app = express();
  app.use(express.json());
  app.use('/api/reports', reportsRoutes);
  app.use('/api/crm', crmSessionRoutes);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  const token = generateToken({ userId: U, email: 'a@test.local', role: 'admin' } as never);
  const get = (path: string) => new Promise<any>((resolve, reject) => {
    http.get({ port, path, headers: { Authorization: `Bearer ${token}` } }, (r) => { let t = ''; r.on('data', (c) => (t += c)); r.on('end', () => resolve(JSON.parse(t))); }).on('error', reject);
  });
  const loc = await get('/api/reports/people/locations');
  check('cities merge case (Visakhapatnam = 2)', loc.cities.find((c: any) => c.city === 'Visakhapatnam')?.count === 2, loc);
  check('placed 3 of 4', loc.placed === 3 && loc.total === 4, loc);
  check('states listed', loc.states.length === 2, loc.states);
  const byCity = await get('/api/reports/people/by-location?city=visakhapatnam');
  check('by city', byCity.people.length === 2, byCity);
  const byState = await get('/api/reports/people/by-location?state=Tamilnadu');
  check('prasadam place counts', byState.people.length === 1 && byState.people[0].area === 'Vadasery', byState);
  check('by area word', (await get('/api/reports/people/by-location?q=vadasery')).people.length === 1);
  check('by pincode word', (await get('/api/reports/people/by-location?q=530002')).people.length === 1);
  check('no filter = only placed people', (await get('/api/reports/people/by-location')).people.length === 3);
  const s1 = await get('/api/crm/search?q=Nagercoil');
  check('top bar: city', s1.people.length === 1 && /Nagercoil/.test(s1.people[0].location ?? ''), s1);
  const s2 = await get('/api/crm/search?q=530001');
  check('top bar: 6-digit pincode', s2.people.length === 1 && s2.people[0].name === 'Asha', s2);
  const s3 = await get('/api/crm/search?q=9000000004');
  check('top bar: phone still works', s3.people.length === 1 && s3.people[0].name === 'Dev', s3);
  const s4 = await get('/api/crm/search?q=andhra');
  check('top bar: state', s4.people.length === 2, s4);
  server.close(); await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
