// Birthdays and anniversaries of the sites' donors: only site donors, soonest first, who is missing, a caller can save.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-occasions.ts

import '../src/bootTimezone';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import express from 'express';
import http from 'http';
import { generateToken } from '../src/middleware/auth';
import occasionsRoutes from '../src/routes/occasions';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error(`Refusing to run on "${dbName}". Use a _test database.`); process.exit(1); }

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 400));
  if (!ok) failures++;
};
const ist = (offsetDays: number, year: number) => {
  const d = new Date(Date.now() + 5.5 * 3600e3 + offsetDays * 86400e3);
  return `${year}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE leads, donations, people, users RESTART IDENTITY CASCADE`);
  const p = async (name: string, phone: string, dob: string | null, ann: string | null, hidden = false) =>
    (await pool.query(`INSERT INTO people (name, phone, date_of_birth, anniversary_date, hidden_at, hidden_reason) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [name, phone, dob, ann, hidden ? new Date() : null, hidden ? 'test donor' : null])).rows[0].id as string;
  const give = (who: string, site: string, amount: number, purpose = 'Annadana Seva') =>
    pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site) VALUES ($1,$2,'one-time',$3,'upi','website',$4)`, [who, amount, purpose, site]);

  const today = await p('Today Birthday', '9000000001', ist(0, 1980), null);
  const soon = await p('Soon Anniv', '9000000002', null, ist(5, 2010));
  const far = await p('Far Birthday', '9000000003', ist(60, 1990), null);
  const yest = await p('Yesterday Birthday', '9000000004', ist(-1, 1985), null);
  const noYear = await p('Day Only', '9000000005', ist(3, 1900), null);
  const nonSite = await p('Not A Site Donor', '9000000006', ist(1, 1980), null);
  const hidden = await p('Hidden Donor', '9000000007', ist(1, 1980), null, true);
  const none = await p('No Dates', '9000000008', null, null);
  const none2 = await p('No Dates Big', '9000000009', null, null);
  for (const [who, site, amt] of [[today, 'hkmv', 500], [soon, 'annadan', 1000], [far, 'hkmv', 300], [yest, 'hkmv', 100], [noYear, 'annadan', 200], [hidden, 'hkmv', 100], [none, 'hkmv', 100], [none2, 'annadan', 9000]] as const) await give(who, site, amt);
  await give(nonSite, 'drm', 700, 'Manual');

  const ADMIN = '11111111-1111-1111-1111-111111111111';
  const CALLER = '22222222-2222-2222-2222-222222222222';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1,'Admin','a@t','x','admin'), ($2,'Caller','c@t','x','caller')`, [ADMIN, CALLER]);
  const tok = generateToken({ userId: CALLER, role: 'caller' } as never);
  const app = express(); app.use(express.json()); app.use('/api/occasions', occasionsRoutes);
  const server = app.listen(0); await new Promise((ok) => server.once('listening', ok));
  const port = (server.address() as { port: number }).port;
  const call = (method: string, path: string, body?: unknown) => new Promise<any>((ok, bad) => {
    const r = http.request({ port, path, method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' } }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(d) }));
    });
    r.on('error', bad); r.end(body ? JSON.stringify(body) : undefined);
  });

  let r = await call('GET', '/api/occasions/upcoming?days=30');
  const names = r.body.rows.map((x: any) => x.name);
  check('30 days: today, the day-only one, the anniversary - soonest first', names.join() === 'Today Birthday,Day Only,Soon Anniv', names);
  check('not a site donor, hidden donor, passed birthday and one 60 days away are left out', !['Not A Site Donor', 'Hidden Donor', 'Yesterday Birthday', 'Far Birthday'].some((n) => names.includes(n)), names);
  check('today is 0 days away and shows the age', r.body.rows[0].days_until === 0 && r.body.rows[0].years === new Date().getFullYear() - 1980, r.body.rows[0]);
  check('a year that is not real shows no age', r.body.rows[1].years === null, r.body.rows[1]);
  check('the anniversary says its kind and the last seva', r.body.rows[2].kind === 'anniversary' && r.body.rows[2].last_seva === 'Annadana Seva', r.body.rows[2]);
  r = await call('GET', '/api/occasions/upcoming?days=90&kind=birthday');
  check('90 days, birthdays only: now includes the far one, no anniversary', r.body.rows.map((x: any) => x.name).join() === 'Today Birthday,Day Only,Far Birthday', r.body.rows.map((x: any) => x.name));
  check('coverage counts site donors only', r.body.coverage.donors === 7 && r.body.coverage.with_birthday === 4 && r.body.coverage.with_anniversary === 1, r.body.coverage);

  r = await call('GET', '/api/occasions/missing?missing=birthday');
  check('missing birthdays: biggest giver first, site donors only', r.body.rows.map((x: any) => x.name).slice(0, 2).join() === 'No Dates Big,Soon Anniv' && !r.body.rows.some((x: any) => x.name === 'Not A Site Donor'), r.body.rows.map((x: any) => x.name));
  r = await call('GET', '/api/occasions/missing?search=9000000009');
  check('search by number', r.body.total === 1 && r.body.rows[0].name === 'No Dates Big', r.body);

  r = await call('PUT', `/api/occasions/${none2}/dates`, { date_of_birth: '1975-03-09' });
  check('a caller can save a birthday', r.status === 200 && r.body.date_of_birth === '1975-03-09' && r.body.anniversary_date === null, r);
  r = await call('PUT', `/api/occasions/${none2}/dates`, { anniversary_date: '2001-11-20' });
  const row = (await pool.query(`SELECT date_of_birth, anniversary_date, name, phone FROM people WHERE id = $1`, [none2])).rows[0];
  check('saving the anniversary leaves the birthday, name and phone alone', r.status === 200 && row.date_of_birth === '1975-03-09' && row.anniversary_date === '2001-11-20' && row.name === 'No Dates Big' && row.phone === '9000000009', row);
  r = await call('GET', '/api/occasions/missing?missing=birthday&search=9000000009');
  check('once saved they leave the missing-birthday list', r.body.total === 0, r.body);
  for (const bad of ['2999-01-01', '1850-01-01', '2020-02-31', 'tomorrow']) {
    const x = await call('PUT', `/api/occasions/${none}/dates`, { date_of_birth: bad });
    check(`"${bad}" is refused`, x.status === 400, x);
  }
  r = await call('PUT', `/api/occasions/${none}/dates`, {});
  check('nothing sent is refused', r.status === 400, r);
  r = await call('PUT', `/api/occasions/${hidden}/dates`, { date_of_birth: '1980-01-01' });
  check('a hidden donor cannot be changed here', r.status === 404, r);
  r = await call('PUT', `/api/occasions/${far}/dates`, { date_of_birth: '' });
  check('an empty box clears the date', r.status === 200 && r.body.date_of_birth === null, r);

  // Calls: a lead is made and handed to the caller, so the call screen records it.
  r = await call('POST', `/api/occasions/${today}/call`);
  const lead = (await pool.query(`SELECT * FROM leads WHERE id = $1`, [r.body.lead_id])).rows[0];
  check('Call gives a lead, assigned to the caller, tagged birthday', r.status === 200 && lead?.phone === '9000000001' && lead.assigned_to === CALLER && lead.tags.includes('birthday') && lead.person_id === today, { r, lead });
  r = await call('POST', `/api/occasions/${today}/call`);
  check('calling again opens the same lead, no second one', r.status === 200 && r.body.lead_id === lead.id && (await pool.query(`SELECT COUNT(*)::int n FROM leads WHERE phone = '9000000001'`)).rows[0].n === 1, r);
  const OTHER = '33333333-3333-3333-3333-333333333333';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1,'Other Caller','o@t','x','caller')`, [OTHER]);
  await pool.query(`UPDATE leads SET assigned_to = $2 WHERE id = $1`, [lead.id, OTHER]);
  r = await call('POST', `/api/occasions/${today}/call`);
  check("a colleague's donor is not taken", r.status === 409 && /Other Caller/.test(r.body.error), r);
  await pool.query(`UPDATE leads SET assigned_to = $2, do_not_call = true WHERE id = $1`, [lead.id, CALLER]);
  r = await call('POST', `/api/occasions/${today}/call`);
  check('someone who asked not to be called is refused', r.status === 409 && /not to be called/.test(r.body.error), r);
  r = await call('POST', `/api/occasions/${nonSite}/call`);
  check('a donor outside the two sites cannot be opened here', r.status === 404, r);

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
