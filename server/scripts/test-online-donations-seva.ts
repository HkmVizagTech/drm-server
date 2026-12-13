/**
 * Seva category 24 "Online Donations" and its four sub sevas.
 *
 *   NODE_ENV=development DATABASE_URL=...drm_test npx tsx scripts/test-online-donations-seva.ts
 *
 * Starts from the shape production is believed to have (the four rows filed under a category
 * called "Mandir Nirman Seva OL"), applies the change, and checks the receipt picker's data
 * (the same /api/seva-catalog list the two drop-downs are built from), that running it again
 * changes nothing, and that the row ids - which receipts point at - survive.
 */
import '../src/bootTimezone';
import express from 'express';
import http from 'http';
import pool from '../src/db/pool';
import { generateToken } from '../src/middleware/auth';
import { runMigrations } from '../src/db/migrate';
import sevaCatalogRoutes from '../src/routes/sevaCatalog';
import { seedSevaCatalog, resolveSeva, dccSevaOf, dccAccountTypeOf } from '../src/services/sevaCatalog';
import { applyOnlineDonations } from '../src/services/onlineDonationsSeva';
import { buildOfflineBody } from '../src/services/hkmvClient';

const dbName = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
if (!/_test$/.test(dbName)) {
  console.error(`Refusing to run: DATABASE_URL points at "${dbName || '(unset)'}". Use a _test database.`);
  process.exit(1);
}

const app = express();
app.use(express.json());
app.use('/api/seva-catalog', sevaCatalogRoutes);
const CALLER = '33333333-3333-3333-3333-333333333333';
const token = generateToken({ userId: CALLER, email: 'c@t', role: 'caller' } as never);
let base = '';
const getList = () =>
  new Promise<any>((resolve, reject) => {
    const u = new URL(`${base}/api/seva-catalog?active=true`);
    http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) return console.log(`  ok   ${label}`);
  failures++;
  console.error(`  FAIL ${label}\n       expected ${e}\n       got      ${a}`);
};

const WANT = [
  { subCategoryId: 115, subCategory: 'Annadana Seva OL', code: 'ANOL' },
  { subCategoryId: 116, subCategory: 'Gau Seva OL', code: 'GSOL' },
  { subCategoryId: 117, subCategory: 'Square Feet Seva OL', code: 'SFOL' },
  { subCategoryId: 119, subCategory: 'Mandir Nirman Seva OL', code: 'MNOL' },
  { subCategoryId: 128, subCategory: 'Brick Seva OL', code: 'BSOL' },
];
const snapshot = async () =>
  (await pool.query(`SELECT * FROM seva_catalog ORDER BY account_type, sub_category_id, COALESCE(sub_code_id, 0)`)).rows;
const category24 = async () => {
  const l = await getList();
  return l.sevas
    .filter((s: any) => s.categoryId === 24)
    .map((s: any) => ({ category: s.category, subCategoryId: s.subCategoryId, subCategory: s.subCategory, code: s.code, subCode: s.subCode, subCodeId: s.subCodeId }))
    .sort((a: any, b: any) => a.subCategoryId - b.subCategoryId);
};
const WANT_LISTED = WANT.map((w) => ({ category: 'Online Donations', ...w, subCode: null, subCodeId: null }));

async function main() {
  const m = await runMigrations();
  check('the migration applies', m.ok, true);
  await pool.query(`TRUNCATE seva_catalog, qr_payments, collections, donations, person_names, people, users RESTART IDENTITY CASCADE`);
  await pool.query(`INSERT INTO users (id, name, email, password_hash, role) VALUES ($1,'Caller','c@t','x','caller')`, [CALLER]);
  await seedSevaCatalog();
  const api = http.createServer(app).listen(0);
  await new Promise((r) => api.once('listening', r));
  base = `http://127.0.0.1:${(api.address() as any).port}`;

  console.log('\n--- before: the four sit under a category called "Mandir Nirman Seva OL" ---');
  for (const [id, n, c] of [[115, 'Annadana Seva OL', 'ANOL'], [116, 'Gau Seva OL', 'GSOL'], [117, 'Square Feet Seva OL', 'SFOL'], [119, 'Mandir Nirman Seva OL', 'MNOL']] as const) {
    await pool.query(
      `INSERT INTO seva_catalog (category, category_id, code, sub_category, sub_category_id, source) VALUES ('Mandir Nirman Seva OL', 99, $1, $2, $3, 'import')`,
      [c, n, id]
    );
  }
  const idsBefore = (await pool.query(`SELECT id, sub_category_id FROM seva_catalog WHERE sub_category_id IN (115,116,117,119) AND account_type = 'HKMI' ORDER BY sub_category_id`)).rows;
  check('four rows, one per sub seva', idsBefore.length, 4);
  check('category 24 is empty', await category24(), []);

  console.log('\n--- a dry run writes nothing ---');
  const snap0 = await snapshot();
  const dry = await applyOnlineDonations(pool, { apply: false });
  check('it reports four updates and one addition (Brick Seva OL)', [dry.updated.length, dry.inserted.length, dry.applied], [4, 1, false]);
  check('the catalog is untouched', await snapshot(), snap0);

  console.log('\n--- applying ---');
  const r1 = await applyOnlineDonations(pool);
  check('four rows corrected and Brick Seva OL added, no problems', [r1.updated.length, r1.inserted.length, r1.problems], [4, 1, []]);
  check('category 24 "Online Donations" lists exactly the five, with their ids, names and codes', await category24(), WANT_LISTED);
  check('no category called "Mandir Nirman Seva OL" is left', (await getList()).sevas.filter((s: any) => s.category === 'Mandir Nirman Seva OL').length, 0);
  check('the same rows (same ids) were updated, nothing deleted',
    (await pool.query(`SELECT id, sub_category_id FROM seva_catalog WHERE sub_category_id IN (115,116,117,119) AND account_type = 'HKMI' ORDER BY sub_category_id`)).rows, idsBefore);
  check('the rest of the catalog is untouched',
    (await pool.query(`SELECT COUNT(*)::int AS n FROM seva_catalog WHERE sub_category_id NOT IN (115,116,117,119) OR account_type <> 'HKMI'`)).rows[0].n,
    snap0.filter((r) => !(r.account_type === 'HKMI' && [115, 116, 117, 119].includes(r.sub_category_id))).length);

  console.log('\n--- running it again changes nothing ---');
  const snap1 = await snapshot();
  const r2 = await applyOnlineDonations(pool);
  check('nothing updated or added', [r2.updated.length, r2.inserted.length, r2.unchanged.length, r2.problems], [0, 0, 5, []]);
  check('every row is byte-for-byte the same, updated_at included', await snapshot(), snap1);
  check('category 24 is still the same five', await category24(), WANT_LISTED);

  console.log('\n--- what DCC gets for each (HKM site, account 4) ---');
  const expected = [
    [115, 'ANOL'], [116, 'GSOL'], [117, 'SFOL'], [119, 'MNOL'], [128, 'BSOL'],
  ] as const;
  for (const [id, code] of expected) {
    const row = (await pool.query(`SELECT id FROM seva_catalog WHERE sub_category_id = $1 AND account_type = 'HKMI'`, [id])).rows[0].id;
    const s = (await resolveSeva(row))!;
    check(`${s.name}: category 24, sub category ${id}, code text ${code}`, [dccSevaOf(s), dccAccountTypeOf(s), s.name, s.code], [{ category: 24, subCategory: id, subCategoryCode: code }, 4, WANT.find((w) => w.subCategoryId === id)!.subCategory, code]);
    const b: any = buildOfflineBody('hkmv', { donorName: 'D', donorMobile: '9', amount: 1, paymentMode: 'cash', referenceNo: 'r', sevaName: s.name, sevaCode: s.code, dccSeva: dccSevaOf(s), dccAccountType: 4 });
    check(`  ...as posted`, [b.sevaCode, b.dccSevaCategory, b.dccSevaSubCategory, b.dccSevaSubCategoryCode], [code, 24, id, code]);
  }

  console.log('\n--- nothing there yet: the four are added ---');
  await pool.query(`DELETE FROM seva_catalog WHERE sub_category_id IN (115,116,117,119) AND account_type = 'HKMI'`);
  const r3 = await applyOnlineDonations(pool);
  check('five added', [r3.inserted.length, r3.updated.length, r3.problems], [5, 0, []]);
  check('category 24 lists the five', await category24(), WANT_LISTED);
  const snap3 = await snapshot();
  await applyOnlineDonations(pool);
  check('and again changes nothing', await snapshot(), snap3);

  console.log('\n--- a switched-off seva stays switched off ---');
  await pool.query(`UPDATE seva_catalog SET is_active = FALSE WHERE sub_category_id = 116 AND account_type = 'HKMI'`);
  const r4 = await applyOnlineDonations(pool);
  check('it is flagged, not switched on', [r4.notices.length, (await category24()).map((s: any) => s.subCategoryId)], [1, [115, 117, 119]]);
  await pool.query(`UPDATE seva_catalog SET is_active = TRUE WHERE sub_category_id = 116 AND account_type = 'HKMI'`);

  console.log('\n--- an unexpected catalog is left alone ---');
  await pool.query(`UPDATE seva_catalog SET category = 'Mandir Nirman Seva OL', category_id = 99 WHERE sub_category_id IN (115,116,117,119) AND account_type = 'HKMI'`);
  await pool.query(`INSERT INTO seva_catalog (category, category_id, code, sub_category, sub_category_id, source) VALUES ('Something Else', 24, 'ZZ', 'Other', 900, 'manual')`);
  const snap5 = await snapshot();
  const r5 = await applyOnlineDonations(pool);
  check('category id 24 held by another category: refused, nothing changed', [r5.problems.length > 0, r5.applied, await snapshot()], [true, false, snap5]);
  await pool.query(`DELETE FROM seva_catalog WHERE sub_category_id = 900`);
  await pool.query(`UPDATE seva_catalog SET sub_code = 'Named', sub_code_id = 7 WHERE sub_category_id = 115 AND account_type = 'HKMI'`);
  const snap6 = await snapshot();
  const r6 = await applyOnlineDonations(pool);
  check('a sub category that already has sub codes: refused, nothing changed', [r6.problems.length > 0, await snapshot()], [true, snap6]);

  api.close();
  await pool.end();
  if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
  console.log('\nall passed');
}
main().catch((e) => { console.error(e); process.exit(1); });
