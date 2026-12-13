/**
 * Put the four online sevas under seva category 24 "Online Donations" in the seva catalog.
 *
 * Report first: with no flag this writes NOTHING and says what it would do.
 *   --apply   makes the change, in one transaction.
 *
 * Rows are added or corrected, never deleted; is_active is never touched. Safe to run twice.
 * If the catalog is not shaped the way this expects it changes nothing and says why.
 *
 *   npm run fix:onlinedonations            (report)
 *   npm run fix:onlinedonations -- --apply
 */
import '../src/bootTimezone';
import pool from '../src/db/pool';
import { applyOnlineDonations } from '../src/services/onlineDonationsSeva';

const APPLY = process.argv.includes('--apply');

async function main() {
  const u = new URL(process.env.DATABASE_URL!);
  console.log(`database: ${u.hostname}/${u.pathname.slice(1)}   mode: ${APPLY ? 'APPLY' : 'report only (nothing is written)'}`);
  const before = await pool.query(
    `SELECT account_type, category, category_id, sub_category_id, sub_category, sub_code, sub_code_id, code, is_active FROM seva_catalog
      WHERE sub_category_id IN (115,116,117,119,128) OR category_id = 24 OR category ~* 'online|mandir nirman' OR sub_category ~* ' OL$'
      ORDER BY account_type, category_id, sub_category_id, sub_code_id`
  );
  console.log('rows that look related, as they are now:');
  console.table(before.rows);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await applyOnlineDonations(client, { apply: APPLY });
    if (r.problems.length) await client.query('ROLLBACK');
    else await client.query('COMMIT');
    console.log(JSON.stringify(r, null, 2));
    if (r.problems.length) {
      console.error('\nNOTHING WAS CHANGED. Fix the above first.');
      process.exitCode = 1;
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
