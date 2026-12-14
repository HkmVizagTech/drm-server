// Reports: collections against the period before, donors new vs returning, gift bands, quiet donors.
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-reports.ts
import './_no-live-env';
import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { generateToken } from '../src/middleware/auth';
import reportsRoutes from '../src/routes/reports';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error('Refusing to run: use a _test database.'); process.exit(1); }
let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => { console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 400)); if (!ok) failures++; };

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE donations, people, users RESTART IDENTITY CASCADE`);
  const U = '44444444-4444-4444-4444-444444444444';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1, 'Admin', 'a@test.local', 'x', 'admin')`, [U]);
  const mk = async (name: string, phone: string, city?: string) =>
    (await pool.query(`INSERT INTO people (name, phone, address_city, address_state) VALUES ($1, $2, $3, $4) RETURNING id`, [name, phone, city ?? null, city ? 'Andhra Pradesh' : null])).rows[0].id as string;
  const gift = (pid: string, amount: number, daysAgo: number, extra: { purpose?: string; site?: string; mode?: string; utm?: string } = {}) =>
    pool.query(
      `INSERT INTO donations (person_id, amount, purpose, payment_mode, source_site, utm_campaign, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() - make_interval(days => $7::int))`,
      [pid, amount, extra.purpose ?? 'Annadana Seva', extra.mode ?? 'upi', extra.site ?? 'hkmv', extra.utm ?? null, daysAgo]
    );
  const a = await mk('Asha', '9000000001', 'Visakhapatnam'); // first gift 200 days ago, again 5 days ago: returning
  const b = await mk('Bala', '9000000002'); // first gift 3 days ago: new
  const c = await mk('Chitra', '9000000003', 'Guntur'); // last gift 250 days ago: quiet
  const d = await mk('Dev', '9000000004'); // gift 40 days ago: previous period only
  await gift(a, 1000, 200); await gift(a, 2000, 5, { utm: 'ekd' });
  await gift(b, 20000, 3, { purpose: 'Brick Seva', site: 'annadan', mode: 'bank' });
  await gift(c, 5000, 250); await gift(d, 400, 40);

  const app = express();
  app.use(express.json());
  app.use('/api/reports', reportsRoutes);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  const token = generateToken({ userId: U, email: 'a@test.local', role: 'admin' } as never);
  const get = (path: string) => new Promise<any>((resolve, reject) => {
    http.get({ port, path, headers: { Authorization: `Bearer ${token}` } }, (r) => { let t = ''; r.on('data', (x) => (t += x)); r.on('end', () => resolve(JSON.parse(t))); }).on('error', reject);
  });

  const col = await get('/api/reports/collections');
  check('this period: 2 donors, Rs 22,000', col.now.total === 22000 && col.now.donors === 2 && col.now.count === 2, col.now);
  check('previous period compared (Rs 400)', col.prev.total === 400 && col.prev.count === 1, col.prev);
  check('daily series', col.grain === 'day' && col.series.length === 2, col.series);
  check('by seva', col.byPurpose.some((x: any) => x.label === 'Brick Seva' && x.total === 20000), col.byPurpose);
  check('by campaign (utm)', col.byCampaign.some((x: any) => x.label === 'ekd') && col.byCampaign.some((x: any) => x.label === 'No campaign'), col.byCampaign);
  check('by mode', col.byMode.some((x: any) => x.label === 'bank'), col.byMode);
  const wide = await get('/api/reports/collections?from=2026-01-01');
  check('long range is monthly', wide.grain === 'month', wide.grain);
  const ins = await get('/api/reports/donors/insights');
  check('new vs returning', ins.donors === 2 && ins.new_donors === 1 && ins.returning_donors === 1, ins);
  check('gift bands', ins.bands.length === 2 && ins.bands.some((x: any) => x.label === 'Rs 1,500 - 4,999') && ins.bands.some((x: any) => x.label === 'Rs 10,000 - 24,999'), ins.bands);
  check('quiet counts + repeat', ins.all_time.quiet_6m === 1 && ins.all_time.repeat_donors === 1 && ins.all_time.donors === 4, ins.all_time);
  const q = await get('/api/reports/donors/quiet?months=6');
  check('quiet 6 months = Chitra (with city)', q.donors.length === 1 && q.donors[0].name === 'Chitra' && q.donors[0].city === 'Guntur', q);
  const nw = await get('/api/reports/donors/new');
  check('new donors = Bala', nw.donors.length === 1 && nw.donors[0].name === 'Bala', nw);
  check('bad dates fall back, never crash', (await get('/api/reports/collections?from=nope&to=x')).range.days === 30);
  server.close(); await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
