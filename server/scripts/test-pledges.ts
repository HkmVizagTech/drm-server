// Pledge tracker: promises made on calls, and whether the donor gave.
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-pledges.ts

import '../src/bootTimezone';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import express from 'express';
import http from 'http';
import { generateToken } from '../src/middleware/auth';
import pledgeRoutes from '../src/routes/pledges';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) { console.error(`Refusing to run on "${dbName}". Use a _test database.`); process.exit(1); }

let failures = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${n}`, ok ? '' : JSON.stringify(d)?.slice(0, 600));
  if (!ok) failures++;
};

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE lead_reminders, leads, donations, people, users RESTART IDENTITY CASCADE`);
  const ADMIN = '11111111-1111-1111-1111-111111111111', A = '22222222-2222-2222-2222-222222222222', B = '33333333-3333-3333-3333-333333333333';
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role, active) VALUES ($1,'Admin','a@t','x','admin',true), ($2,'Asha Caller','c1@t','x','caller',true), ($3,'Bala Caller','c2@t','x','caller',true)`, [ADMIN, A, B]);

  const person = async (name: string, phone: string) => (await pool.query(`INSERT INTO people (name, phone) VALUES ($1,$2) RETURNING id`, [name, phone])).rows[0].id as string;
  const lead = async (phone: string, owner: string) => (await pool.query(`INSERT INTO leads (phone, name, assigned_to) VALUES ($1,$2,$3) RETURNING id`, [phone, `Donor ${phone}`, owner])).rows[0].id as string;
  // due: days from now (negative = past); madeDaysAgo: when the promise was saved
  const pledge = async (leadId: string, dueDays: number, amount: number | null, madeDaysAgo = 10, status = 'open') =>
    (await pool.query(
      `INSERT INTO lead_reminders (lead_id, title, due_at, expected_amount, status, created_by, created_at)
       VALUES ($1,'Said they would give', now() + make_interval(days => $2::int), $3, $4, (SELECT assigned_to FROM leads WHERE id=$1), now() - make_interval(days => $5::int)) RETURNING id`,
      [leadId, dueDays, amount, status, madeDaysAgo]
    )).rows[0].id as string;
  const gift = (pid: string, amount: number, daysAgo: number) =>
    pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, source_page, created_at) VALUES ($1,$2,'one-time','general','upi','website','hkmv','/',NOW() - make_interval(days => $3::int))`, [pid, amount, daysAgo]);

  // Asha: kept (gave 5000 of 5000), part (gave 2000 of 5000), overdue (nothing), coming (in 5 days), dismissed (left out)
  const kept = await pledge(await lead('9000000001', A), -3, 5000); await gift(await person('Kept', '9000000001'), 5000, 2);
  const part = await pledge(await lead('9000000002', A), -3, 5000); await gift(await person('Part', '+91 90000 00002'), 2000, 2);
  const over = await pledge(await lead('9000000003', A), -3, 3000);
  const soon = await pledge(await lead('9000000004', A), 5, 1000);
  await pledge(await lead('9000000005', A), -2, 1000, 10, 'dismissed');
  // a gift from BEFORE the promise does not count
  const early = await pledge(await lead('9000000006', A), -1, 1500, 5); await gift(await person('Early', '9000000006'), 1500, 20);
  // no amount said: any gift keeps it
  const noamt = await pledge(await lead('9000000007', B), -1, null); await gift(await person('NoAmt', '9000000007'), 100, 1);
  // due today
  const today = await pledge(await lead('9000000008', B), 0, 800);
  // two promises, one gift: only the newest promise made before the gift is credited
  const lTwo = await lead('9000000009', B); const pTwo = await person('Two', '9000000009');
  const older = await pledge(lTwo, -5, 1000, 20); const newer = await pledge(lTwo, -1, 1000, 8); await gift(pTwo, 1000, 3);
  // an old promise outside the window
  await pledge(await lead('9000000010', B), -100, 500, 200);

  const server = express().use('/api/pledges', pledgeRoutes).listen(0); await new Promise((ok) => server.once('listening', ok));
  const port = (server.address() as any).port;
  const get = (path: string, tok?: string) => new Promise<any>((ok, bad) => http.get({ port, path, headers: tok ? { authorization: `Bearer ${tok}` } : {} }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ status: res.statusCode, body: d ? JSON.parse(d) : {} })); }).on('error', bad));
  const tok = (id: string, role: string) => generateToken({ userId: id, email: 'x@t', role } as any);

  const r = await get('/api/pledges?days=90', tok(ADMIN, 'admin'));
  const by = (id: string) => r.body.rows.find((x: any) => x.id === id);
  check('admin gets the board', r.status === 200 && r.body.rows.length === 9, r.body);
  check('given in full = kept', by(kept)?.state === 'kept' && by(kept).received === 5000, by(kept));
  check('phone written differently still matches; less than promised = part, 3000 short', by(part)?.state === 'part' && by(part).short_by === 3000, by(part));
  check('nothing given, date passed = overdue', by(over)?.state === 'overdue' && by(over).gifts === 0, by(over));
  check('a future date = coming', by(soon)?.state === 'coming', by(soon));
  check('a gift made before the promise does not count', by(early)?.state === 'overdue', by(early));
  check('no amount said: any gift keeps it', by(noamt)?.state === 'kept' && by(noamt).promised === null, by(noamt));
  check('due today', by(today)?.state === 'today', by(today));
  check('one gift is credited to the newest promise only', by(newer)?.state === 'kept' && by(older)?.state === 'overdue', [by(older), by(newer)]);
  check('dismissed promises are left out', !r.body.rows.some((x: any) => x.phone === '9000000005'), r.body.rows.length);
  check('a promise older than the window is left out', !r.body.rows.some((x: any) => x.phone === '9000000010'));
  const t = r.body.totals;
  check('totals: 2 kept+... by-state counts', t.by_state.kept === 3 && t.by_state.part === 1 && t.by_state.overdue === 3 && t.by_state.today === 1 && t.by_state.coming === 1, t);
  check('overdue amount = what is still promised and not given', t.overdue_amount === 3000 + 1500 + 1000, t);
  const ca = r.body.by_caller.find((c: any) => c.name === 'Asha Caller');
  check('per caller counts', ca && ca.count === 6 - 1 + 0 && ca.kept === 1 && ca.part === 1 && ca.overdue === 2, ca);

  const mine = await get('/api/pledges?days=90', tok(B, 'caller'));
  check('a caller sees only their own', mine.status === 200 && mine.body.rows.every((x: any) => x.owner === 'Bala Caller') && mine.body.rows.length === 4, mine.body.rows?.map((x: any) => x.owner));
  const none = await get('/api/pledges');
  check('no sign-in is refused', none.status === 401, none.status);
  const vol = await get('/api/pledges', tok(ADMIN, 'devotee'));
  check('a devotee is refused', vol.status === 403, vol.status);

  server.close(); await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
