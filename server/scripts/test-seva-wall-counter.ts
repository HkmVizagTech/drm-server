/**
 * The live counter: a brick printed on the spot at an event is recorded against its donation with a
 * photo, so it never comes back to "Bricks to print".
 *
 *   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-seva-wall-counter.ts
 */
import './_no-live-env'; // first: blank every live setting (Omni, Flaxxa, R2...) before any module reads it
import '../src/bootTimezone';
// Reminders wait until 9am in real use; the test must not depend on the clock.
process.env.SEVA_REMINDER_FROM_HOUR = '0';
// The test donations are dated from August; the wall's real start day (1 Sep) is tested at the end.
process.env.SEVA_WALL_FROM = '2026-01-01';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { generateToken, confineRole } from '../src/middleware/auth';
import { runMigrations } from '../src/db/migrate';
import sevaWallRoutes, { raiseWallReminders, wallStart } from '../src/routes/sevaWall';
import sevaWallPublic from '../src/routes/sevaWallPublic';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) {
  console.error(`Refusing to run: DATABASE_URL points at "${dbName || '(unset)'}". Use a _test database.`);
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use('/api', confineRole('brick_printer', ['/seva-wall', '/auth/me']));
app.use('/api/seva-wall', sevaWallRoutes);
app.use(sevaWallPublic);
// Stands in for "any other part of DRM" to prove the printer cannot reach it.
app.get('/api/people', (_req, res) => res.json({ people: ['secret'] }));
let base = '';

const ids = {
  admin: '11111111-1111-1111-1111-111111111111',
  printer: '22222222-2222-2222-2222-222222222222',
  caller: '33333333-3333-3333-3333-333333333333',
  accountant: '44444444-4444-4444-4444-444444444444',
};
const tokens = Object.fromEntries(
  (Object.keys(ids) as (keyof typeof ids)[]).map((r) => [
    r,
    generateToken({ userId: ids[r], email: `${r}@t`, role: r === 'printer' ? 'brick_printer' : r } as never),
  ])
) as Record<keyof typeof ids, string>;

const call = (as: keyof typeof ids | null, method: string, path: string, body?: unknown) =>
  new Promise<any>((resolve, reject) => {
    const u = new URL(`${base}${path}`);
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
        headers: {
          ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}),
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const type = String(res.headers['content-type'] ?? '');
          if (type.startsWith('image/')) return resolve({ http: res.statusCode, type, bytes: raw.length });
          try { resolve({ http: res.statusCode, ...JSON.parse(raw.toString() || '{}') }); }
          catch { resolve({ http: res.statusCode }); }
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });

/** A plain fetch of a public address: no login, the body as text. */
const getRaw = (path: string) =>
  new Promise<{ http: number; type: string; text: string; bytes: number }>((resolve, reject) => {
    const u = new URL(path.startsWith('http') ? path : `${base}${path}`);
    http.get({ hostname: u.hostname, port: u.port, path: u.pathname }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        resolve({ http: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text: raw.toString('utf8'), bytes: raw.length });
      });
    }).on('error', reject);
  });

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) return console.log(`  ok   ${label}`);
  failures++;
  console.error(`  FAIL ${label}\n       expected ${e}\n       got      ${a}`);
};

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const pic = { mime: 'image/png', base64: PNG.toString('base64') };

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE drm_notifications, seva_wall_items, leads, donations, person_names, people, users RESTART IDENTITY CASCADE`);
  for (const [role, id] of Object.entries(ids)) {
    await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1,$2,$3,'x',$4)`,
      [id, role, `${role}@t`, role === 'printer' ? 'brick_printer' : role]);
  }
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  const pid = (await pool.query(`INSERT INTO people (name, phone) VALUES ('Asha Rao', '9000000001') RETURNING id`)).rows[0].id as string;
  const gift = async (amount: number, purpose: string, ext: string | null = null) =>
    (await pool.query(
      `INSERT INTO donations (person_id, amount, payment_mode, purpose, source_site, receipt_number, external_ref, created_at)
       VALUES ($1,$2,'cash',$3,'hkmv','R-C',$4,NOW()) RETURNING id`, [pid, amount, purpose, ext]
    )).rows[0].id as string;
  const printQueue = async () => (await call('admin', 'GET', '/api/seva-wall?view=print')).rows.map((x: any) => x.ref);

  console.log('\n--- a brick printed at the counter ---');
  const shared = await gift(5000, 'Brick Seva');
  const waiting = await gift(2100, 'Square foot seva');
  const viaSite = await gift(3000, 'Brick Seva', 'SITE-777');
  check('all three start in Bricks to print', (await printQueue()).length, 3);

  let r = await call('caller', 'POST', '/api/seva-wall/counter', { donation_id: shared, ...pic, shared: true });
  check('photo + shared with the donor: finished at once', [r.http, r.status, r.finished], [201, 'sent', true]);
  r = await call('accountant', 'POST', '/api/seva-wall/counter', { donation_id: waiting, ...pic, shared: false });
  check('photo, not shared yet: waits for the callers, nothing left to print', [r.http, r.status, r.finished], [201, 'in_review', false]);
  r = await call('admin', 'POST', '/api/seva-wall/counter', { external_ref: 'SITE-777', ...pic, shared: false });
  check('a QR receipt (only the site id) finds its donation', [r.http, r.ref], [201, viaSite]);
  check('none of them is in Bricks to print any more', await printQueue(), []);

  const row = (await pool.query(`SELECT status, called_at IS NOT NULL AS called, whatsapp_sent_at IS NOT NULL AS wa FROM seva_wall_items WHERE donation_id = $1`, [shared])).rows[0];
  check('the donor counts as met and messaged', [row.status, row.called, row.wa], ['sent', true, true]);
  const waitRow = (await pool.query(`SELECT status, called_at IS NOT NULL AS called, whatsapp_sent_at IS NOT NULL AS wa FROM seva_wall_items WHERE donation_id = $1`, [waiting])).rows[0];
  check('the unshared one is called, not messaged: it waits on the callers', [waitRow.status, waitRow.called, waitRow.wa], ['in_review', true, false]);
  const wall = await call('caller', 'GET', '/api/seva-wall?view=contact');
  check('the callers see the unshared one, with its picture', wall.rows.some((x: any) => x.ref === waiting && x.has_image), true);
  check('the history says it was printed at the counter',
    (await pool.query(`SELECT e.action FROM seva_wall_events e JOIN seva_wall_items i ON i.id = e.item_id WHERE i.donation_id = $1 ORDER BY e.id`, [shared])).rows.map((x: any) => x.action),
    ['uploaded', 'counter']);

  console.log('\n--- what is refused ---');
  const plain = await gift(5000, 'Brick Seva');
  check('no picture is refused', (await call('admin', 'POST', '/api/seva-wall/counter', { donation_id: plain, shared: true })).http, 400);
  check('not a picture is refused', (await call('admin', 'POST', '/api/seva-wall/counter', { donation_id: plain, mime: 'text/plain', base64: 'aGk=', shared: true })).http, 400);
  check('a donation that is not a wall seva is refused', (await call('admin', 'POST', '/api/seva-wall/counter', { donation_id: await gift(5000, 'Annadan'), ...pic })).http, 404);
  check('a donation under 1,500 is refused', (await call('admin', 'POST', '/api/seva-wall/counter', { donation_id: await gift(1000, 'Brick Seva'), ...pic })).http, 404);
  check('an unknown site id is a clear 404', (await call('admin', 'POST', '/api/seva-wall/counter', { external_ref: 'NOPE', ...pic })).http, 404);
  check('one already sent cannot be changed', (await call('admin', 'POST', '/api/seva-wall/counter', { donation_id: shared, mime: 'image/png', base64: Buffer.from('another').toString('base64') })).http, 409);
  check('the brick printer has no counter', (await call('printer', 'POST', '/api/seva-wall/counter', { donation_id: plain, ...pic })).http, 403);
  check('nor does a stranger', (await call(null, 'POST', '/api/seva-wall/counter', { donation_id: plain, ...pic })).http, 401);
  check('the failed tries left it in Bricks to print', (await printQueue()).includes(plain), true);

  server.close();
  await pool.end();
  if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
  console.log('\nall passed');
}
main().catch((e) => { console.error(e); process.exit(1); });
