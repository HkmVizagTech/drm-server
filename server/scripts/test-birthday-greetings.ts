// The WhatsApp birthday greeting: who is due, once a year, and what happens when the send fails.
//
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-birthday-greetings.ts

import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
import '../src/bootTimezone';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import { dueToday, greetingName, sendTodaysGreetings, todaysGreetings } from '../src/services/birthdayGreetings';
import { BulkError } from '../src/services/waBulkSend';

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
  await pool.query(`TRUNCATE birthday_greetings, donations, people, crm_settings RESTART IDENTITY CASCADE`);
  const p = async (name: string, phone: string, dob: string | null, hidden = false) =>
    (await pool.query(`INSERT INTO people (name, phone, date_of_birth, hidden_at, hidden_reason) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [name, phone, dob, hidden ? new Date() : null, hidden ? 'test donor' : null])).rows[0].id as string;
  // A gift made a month ago, unless said otherwise: a donor who gave yesterday is not greeted with a link.
  const give = (who: string, site: string, daysAgo = 30) =>
    pool.query(`INSERT INTO donations (person_id, amount, type, purpose, payment_mode, source, source_site, created_at) VALUES ($1, 500, 'one-time', 'Annadana', 'upi', 'website', $2, now() - ($3 || ' days')::interval)`, [who, site, String(daysAgo)]);
  const a = await p('ADARSH DWIVEDI', '9000000001', ist(0, 1974)); await give(a, 'hkmv');
  const b = await p('Kaluri Sai', '9000000002', ist(0, 1990)); await give(b, 'annadan');
  const c = await p('Tomorrow Person', '9000000003', ist(1, 1980)); await give(c, 'hkmv');
  const d = await p('Not A Site Donor', '9000000004', ist(0, 1980)); await give(d, 'drm');
  const e = await p('Hidden Donor', '9000000005', ist(0, 1980), true); await give(e, 'hkmv');
  await p('No Gifts', '9000000006', ist(0, 1980));

  check('names in capitals are title-cased, mixed case is left alone', greetingName('SREEMOYEE UDAYAN ROY') === 'Sreemoyee Udayan Roy' && greetingName('Dr Mounika vadithya') === 'Dr Mounika vadithya' && greetingName('ram kumar') === 'Ram Kumar');
  const due = await dueToday();
  check('due today: site donors with a birthday today, nobody else', due.map((x) => x.name).sort().join() === 'ADARSH DWIVEDI,Kaluri Sai', due);

  let sent: any[] = [];
  const ok = async (rec: any[]) => { sent.push(...rec); return null; };
  let r = await sendTodaysGreetings(ok);
  check('switched off by default: nothing goes out and nobody is marked', r.sent === 0 && !sent.length && (await pool.query(`SELECT 1 FROM birthday_greetings`)).rowCount === 0, r);

  await pool.query(`INSERT INTO crm_settings (key, value) VALUES ('birthday_greetings', '{"enabled": true, "template": "bday", "language": "en_US"}')`);
  r = await sendTodaysGreetings(ok);
  check('on: the two donors are sent, with the name as the only fill-in', r.sent === 2 && sent.length === 2 && sent.every((x) => x.params.length === 1) && sent.find((x) => x.phone === '9000000001').params[0] === 'Adarsh Dwivedi', { r, sent });
  sent = [];
  r = await sendTodaysGreetings(ok);
  check('a second check the same day sends nobody', r.sent === 0 && !sent.length, { r, sent });
  const today = await todaysGreetings();
  check("today's list shows both", today.length === 2, today);

  // Birthday tomorrow-ish: the caller's follow-up brought a gift two days ago, so no donation link on top of that.
  const h = await p('Gave Recently', '9000000010', ist(0, 1970)); await give(h, 'hkmv'); await give(h, 'drm', 2);
  const i = await p('Gave Long Ago', '9000000011', ist(0, 1970)); await give(i, 'hkmv', 10);
  sent = [];
  r = await sendTodaysGreetings(ok);
  check('a donor who gave 2 days ago is not sent the greeting; one who gave 10 days ago is', r.sent === 1 && sent.length === 1 && sent[0].phone === '9000000011', { r, sent });
  const lst = await todaysGreetings();
  const hh = lst.find((x: any) => x.name === 'Gave Recently');
  check('the list says why: skipped, with the amount', hh?.status === 'skipped' && /Gave ₹500/.test(hh.error), hh);
  r = await sendTodaysGreetings(ok);
  check('and the next check does not ask again', r.sent === 0, r);

  // A birthday saved this morning is greeted by the next check; the first two are not sent again.
  await pool.query(`UPDATE people SET date_of_birth = $2 WHERE id = $1`, [c, ist(0, 1980)]);
  sent = [];
  r = await sendTodaysGreetings(ok);
  check('a birthday saved later today is greeted once, the others not again', r.sent === 1 && sent.length === 1 && sent[0].phone === '9000000003', { r, sent });

  // A failed send is taken back so the next check tries again.
  const f = await p('Fails First', '9000000007', ist(0, 1985)); await give(f, 'hkmv');
  let boom = true; sent = [];
  const flaky = async (rec: any[]) => { if (boom) throw new Error('Flaxxa down'); sent.push(...rec); return null; };
  let threw = false;
  try { await sendTodaysGreetings(flaky); } catch { threw = true; }
  check('a failed send throws and leaves the donor un-marked', threw && (await pool.query(`SELECT 1 FROM birthday_greetings WHERE person_id = $1`, [f])).rowCount === 0);
  boom = false;
  r = await sendTodaysGreetings(flaky);
  check('the next check sends them', r.sent === 1 && sent[0].phone === '9000000007', { r, sent });

  // Nobody can be messaged (all opted out): an answer, not an error - they stay marked, no retry loop.
  const g = await p('Opted Out', '9000000008', ist(0, 1985)); await give(g, 'hkmv');
  const none = async () => { throw new BulkError('None of the numbers can be sent to.'); };
  r = await sendTodaysGreetings(none);
  check('everyone left out is not retried', r.sent === 0 && (await pool.query(`SELECT 1 FROM birthday_greetings WHERE person_id = $1`, [g])).rowCount === 1, r);

  // Next year the same donor is greeted again.
  await pool.query(`UPDATE birthday_greetings SET year = year - 1, sent_on = sent_on - 365`);
  r = await sendTodaysGreetings(ok);
  check('a year later they are due again', r.sent >= 2, r);

  await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
