// Bring back every gift and donor the /donations rule hid (services/donationsPageRule.ts) and stop it hiding new
// ones. Anything hidden by hand stays hidden.
//
//   DATABASE_URL=... npx tsx scripts/undo-donations-page-rule.ts

import pool from '../src/db/pool';
import { undoDonationsPageRule } from '../src/services/donationsPageRule';

undoDonationsPageRule()
  .then((n) => console.log(`Brought back ${n.donations} gifts and ${n.people} donors. The rule is off.`))
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => pool.end());
