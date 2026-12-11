// DCC's brick-records API: key check, single and bulk, filed under the devotee's code, duplicates, bad rows.
//   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-dcc-bricks.ts
import './_no-live-env';
import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';
import dccBrickRoutes from '../src/routes/dccBricks';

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

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE devotees, seva_wall_items, users RESTART IDENTITY CASCADE`);
  await pool.query(`INSERT INTO devotees (name, code, phone) VALUES ('Test Dasa', 'TSTD, TD2', '9000000001'), ('Other Dasa', 'OTH', '9000000003'), ('Gone Dasa', 'GONE', '9000000002'), ('Twin A', 'TWIN', '9000000004'), ('Twin B', 'TWIN', '9000000005')`);
  await pool.query(`UPDATE devotees SET active = FALSE WHERE phone = '9000000002'`);

  const app = express();
  app.use(express.json());
  app.use('/api/integrations/dcc/bricks', dccBrickRoutes);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  const call = (body: unknown, key?: string, bearer = false) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const data = JSON.stringify(body);
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(data)) };
      if (key) headers[bearer ? 'Authorization' : 'X-Api-Key'] = bearer ? `Bearer ${key}` : key;
      const req = http.request({ port, path: '/api/integrations/dcc/bricks', method: 'POST', headers }, (r) => {
        let t = '';
        r.on('data', (c) => (t += c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, body: t ? JSON.parse(t) : null }));
      });
      req.on('error', reject);
      req.end(data);
    });

  const rec = (o: Record<string, unknown> = {}) => ({ name: 'Donor One', phone: '9876500001', receipt_number: 'R-1001', devotee_code: 'tstd', amount: 1500, seva: 'Brick', ...o });

  delete process.env.DCC_BRICK_API_KEY;
  check('off until a key is set', (await call(rec(), 'x')).status === 503);
  process.env.DCC_BRICK_API_KEY = 'secret-key-123';
  check('no key refused', (await call(rec())).status === 401);
  check('wrong key refused', (await call(rec(), 'nope')).status === 401);

  const one = await call(rec(), 'secret-key-123');
  check('one record added', one.status === 200 && one.body.added === 1 && one.body.results[0].status === 'added', one.body);
  const row = (await pool.query(`SELECT i.*, u.role, u.name AS owner FROM seva_wall_items i JOIN users u ON u.id = i.created_by WHERE receipt_number = 'R-1001'`)).rows[0];
  const dev = (await pool.query(`SELECT user_id FROM devotees WHERE phone = '9000000001'`)).rows[0];
  check('filed under the devotee account (their portal)', row && row.role === 'devotee' && row.created_by === dev.user_id, row);
  check('print name defaults to donor name, status to_print', row.honoree_name === 'Donor One' && row.status === 'to_print' && row.kind === 'brick', row);

  const again = await call(rec(), 'secret-key-123', true);
  check('same record again is a duplicate (bearer key works)', again.status === 200 && again.body.duplicates === 1 && again.body.added === 0, again.body);

  const bulk = await call(
    { records: [
      rec({ receipt_number: 'R-2001', name: 'A', phone: '9876500002', devotee_code: 'TD2', seva: 'Square foot', print_name: 'Printed A' }),
      rec({ receipt_number: 'R-2002', name: 'B', phone: '9876500003', devotee_code: 'OTH', seva: 'mandir', amount: 5000 }),
      rec({ receipt_number: 'R-2003', devotee_code: 'NOPE', phone: '9876500004' }),
      rec({ receipt_number: 'R-2004', devotee_code: 'GONE', phone: '9876500005' }),
      rec({ receipt_number: 'R-2005', devotee_code: 'TWIN', phone: '9876500006' }),
      rec({ receipt_number: 'R-2006', devotee_code: '', phone: '9876500007' }),
      rec({ receipt_number: 'R-2007', amount: 100, phone: '9876500008' }),
      rec({ receipt_number: 'R-2008', phone: '123', name: 'Short' }),
      rec({ receipt_number: 'R-2009', seva: 'cow', phone: '9876500009' }),
      rec({ receipt_number: 'R-2010', name: 'Good', phone: '9876500010' }),
    ] },
    'secret-key-123'
  );
  const st = (bulk.body?.results ?? []).map((r: any) => r.status).join(',');
  check('bulk: good rows in, bad rows reported, others unaffected', bulk.status === 200 && st === 'added,added,error,error,error,error,error,error,error,added', { st, b: bulk.body });
  const own = (await pool.query(`SELECT i.receipt_number, d.code FROM seva_wall_items i JOIN devotees d ON d.user_id = i.created_by WHERE i.receipt_number IN ('R-2001','R-2002','R-2010') ORDER BY 1`)).rows;
  check('each filed under its own devotee', JSON.stringify(own.map((r) => r.receipt_number + ':' + r.code.split(',')[0])) === JSON.stringify(['R-2001:TSTD', 'R-2002:OTH', 'R-2010:TSTD']), own);
  check('a code can be one of several on the devotee', (await pool.query(`SELECT 1 FROM seva_wall_items WHERE receipt_number='R-2001' AND honoree_name='Printed A' AND kind='square'`)).rowCount === 1);
  check('all failed -> 422', (await call(rec({ devotee_code: 'NOPE', receipt_number: 'R-9' }), 'secret-key-123')).status === 422);
  check('empty body 400', (await call([], 'secret-key-123')).status === 400);
  check('events recorded', ((await pool.query(`SELECT count(*)::int n FROM seva_wall_events WHERE action = 'dcc_added'`)).rows[0].n) === 4);

  server.close();
  await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
