// /donations gifts are hidden from DRM's working screens, kept on the brick page, hidden as they arrive, and the
// whole thing undoes cleanly.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-donations-page-rule.ts

import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
import '../src/bootTimezone';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { applyDonationsPageRule, undoDonationsPageRule } from '../src/services/donationsPageRule';
import express from 'express';
import http from 'http';
import { generateToken } from '../src/middleware/auth';
import prasadamRoutes from '../src/routes/prasadam';
import donationRoutes from '../src/routes/donations';
import peopleRoutes from '../src/routes/people';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error(`Refusing to run on "${dbName}". Use a _test database.`); process.exit(1); }

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 400));
  if (!ok) failures++;
};

async function main() {
  await runMigrations();
  await runMigrations();
  await pool.query(`TRUNCATE prasadam_deliveries, donations, people, crm_settings RESTART IDENTITY CASCADE`);
  const p = async (name: string, phone: string, hidden = false) =>
    (await pool.query(`INSERT INTO people (name, phone, hidden_at, hidden_reason) VALUES ($1, $2, $3, $4) RETURNING id`, [name, phone, hidden ? new Date() : null, hidden ? 'test donor' : null])).rows[0].id as string;
  const give = async (who: string, page: string | null, amount = 2000) =>
    (await pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, source_page) VALUES ($1, $2, 'one-time', 'general', 'upi', 'website', 'hkmv', $3) RETURNING id`, [who, amount, page])).rows[0].id as string;
  const only = await p('Only donations', '9000000101');
  const mixed = await p('Mixed', '9000000102');
  const other = await p('Other page', '9000000103');
  const byHand = await p('Hidden by hand', '9000000104', true);
  const g1 = await give(only, '/Donations/');
  await give(only, 'donations/janmashtami2');
  const g3 = await give(mixed, '/donations');
  const g4 = await give(mixed, '/ekadashi');
  await give(other, '/pitru-paksha');
  const gh = await give(byHand, '/ekadashi');
  await pool.query(`INSERT INTO prasadam_deliveries (person_id, donation_id, address) VALUES ($1, $2, 'a'), ($3, $4, 'b'), ($3, $5, 'c'), ($6, $7, 'd')`, [only, g1, mixed, g3, g4, byHand, gh]);

  const r = await applyDonationsPageRule();
  check('the three /donations gifts and the one donor who had nothing else are hidden', r.donations === 3 && r.people === 1, r);
  const live = (await pool.query(`SELECT p.name, COUNT(d.id)::int AS n FROM live_people p LEFT JOIN live_donations d ON d.person_id = p.id GROUP BY 1 ORDER BY 1`)).rows;
  check('donors and gifts left in DRM: Mixed with its /ekadashi gift, Other page', JSON.stringify(live) === JSON.stringify([{ name: 'Mixed', n: 1 }, { name: 'Other page', n: 1 }]), live);
  const pr = (await pool.query(`SELECT d.address FROM prasadam_deliveries d JOIN people p ON p.id = d.person_id LEFT JOIN donations dn ON dn.id = d.donation_id WHERE p.hidden_at IS NULL AND (dn.id IS NULL OR dn.hidden_at IS NULL)`)).rows.map((x) => x.address);
  check('prasadam: only the /ekadashi gift\'s stays on the queue', pr.join() === 'c', pr);
  const wall = (await pool.query(`SELECT COUNT(*)::int AS n FROM donations d JOIN people p ON p.id = d.person_id
     WHERE (d.hidden_at IS NULL OR d.hidden_reason = 'Given through the website /donations pages') AND (p.hidden_at IS NULL OR p.hidden_reason = 'Given through the website /donations pages')`)).rows[0].n;
  check('the brick page still sees every gift except the hand-hidden donor', wall === 5, wall);

  // The prasadam screen: off the list, but found by a search, marked with its /donations page.
  const ADMIN = '11111111-1111-1111-1111-111111111111';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1, 'Admin', 'a@t', 'x', 'admin') ON CONFLICT DO NOTHING`, [ADMIN]);
  const tok = generateToken({ userId: ADMIN, role: 'admin' } as never);
  const app = express(); app.use(express.json()); app.use('/api/prasadam', prasadamRoutes); app.use('/api/donations', donationRoutes); app.use('/api/people', peopleRoutes);
  const server = app.listen(0); await new Promise((ok) => server.once('listening', ok));
  const port = (server.address() as { port: number }).port;
  const get = (path: string) => new Promise<any>((ok, bad) => http.get({ port, path, headers: { authorization: `Bearer ${tok}` } }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok(JSON.parse(d))); }).on('error', bad));
  let pl = await get('/api/prasadam?status=all');
  check('prasadam list: every parcel, the /donations ones marked (not the hand-hidden donor\'s)', [...pl.deliveries.map((x: any) => x.address)].sort().join() === 'a,b,c' && pl.deliveries.filter((x: any) => x.from_donations_page).map((x: any) => x.address).sort().join() === 'a,b', pl.deliveries);
  pl = await get('/api/prasadam?status=all&search=0101');
  check('searching the donor finds their parcel, marked as from the /donations page', pl.deliveries.length === 1 && pl.deliveries[0].address === 'a' && pl.deliveries[0].from_donations_page === true && pl.deliveries[0].donation_page === '/donations', pl.deliveries);
  pl = await get('/api/prasadam?status=all&search=Mixed');
  check('a donor who also gave elsewhere: both parcels found, only the /donations one marked', pl.deliveries.length === 2 && pl.deliveries.filter((x: any) => x.from_donations_page).map((x: any) => x.address).join() === 'b', pl.deliveries);
  pl = await get('/api/prasadam?status=all&search=0104');
  check('a donor hidden by hand stays hidden even when searched', pl.deliveries.length === 0, pl.deliveries);

  // Donations and Donors screens: the /donations gifts and donors are off the list, found only by a search.
  let dl = await get('/api/donations');
  check('donations list: no /donations gifts', dl.total === 2 && !dl.donations.some((x: any) => x.from_donations_page), dl);
  dl = await get('/api/donations?search=0101');
  check('searching finds the /donations-only donor\'s gifts, marked', dl.total === 2 && dl.donations.every((x: any) => x.from_donations_page === true), dl);
  dl = await get('/api/donations?search=Mixed');
  check('a mixed donor: both gifts found, only the /donations one marked', dl.total === 2 && dl.donations.filter((x: any) => x.from_donations_page).length === 1, dl);
  dl = await get('/api/donations?search=0104');
  check('a hand-hidden donor\'s gifts stay hidden even when searched', dl.total === 0, dl);
  let ppl = await get('/api/people');
  check('donors list: no /donations-only donor', !ppl.people.some((x: any) => x.name === 'Only donations' || x.name === 'Hidden by hand'), ppl.people.map((x: any) => x.name));
  const mixedRow = ppl.people.find((x: any) => x.name === 'Mixed');
  check('the mixed donor\'s count leaves out the /donations gift', Number(mixedRow?.donation_count) === 1, mixedRow);
  ppl = await get('/api/people?search=0101');
  check('searching finds the /donations-only donor, marked', ppl.total === 1 && ppl.people[0].from_donations_page === true && Number(ppl.people[0].donation_count) === 2, ppl);
  ppl = await get('/api/people?search=Mixed');
  check('searched, the mixed donor shows both gifts and is not marked', ppl.total === 1 && Number(ppl.people[0].donation_count) === 2 && !ppl.people[0].from_donations_page, ppl);
  ppl = await get('/api/people?search=0104');
  check('a hand-hidden donor stays hidden even when searched', ppl.total === 0, ppl);
  const prof = await get(`/api/people/${only}`);
  check('the donor\'s own page lists their /donations gifts, marked', prof.donations.length === 2 && prof.donations.every((x: any) => x.from_donations_page), prof);
  server.close();

  const again = await applyDonationsPageRule();
  check('running it again changes nothing', again.donations === 0 && again.people === 0, again);
  await give(other, '/donations');
  const fresh = await applyDonationsPageRule([other]);
  check('a new /donations gift is hidden as it arrives; the donor stays (they gave elsewhere)', fresh.donations === 1 && fresh.people === 0, fresh);
  await give(only, '/ekadashi');
  await applyDonationsPageRule([only]);
  const back = (await pool.query(`SELECT hidden_at FROM people WHERE id = $1`, [only])).rows[0];
  check('a hidden donor who then gives on another page is a donor again', back.hidden_at === null, back);

  const u = await undoDonationsPageRule();
  check('undo brings back every gift the rule hid', u.donations === 4, u);
  const hand = (await pool.query(`SELECT hidden_at FROM people WHERE id = $1`, [byHand])).rows[0];
  check('and leaves the hand-hidden donor hidden', hand.hidden_at !== null, hand);
  await give(other, '/donations/x');
  const off = await applyDonationsPageRule();
  check('after undo the rule is off: new /donations gifts are not hidden', off.donations === 0, off);

  await pool.end();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
