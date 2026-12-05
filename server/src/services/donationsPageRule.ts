// Gifts made through the website's general /donations pages (/donations, /donations/janmashtami2 ...) are kept out
// of DRM's working screens: donations, donors, reports, totals, prasadam, Donor care and calling. The Seva wall
// (brick page) still shows them.
//
// HIDDEN, NOT DELETED. Each gift keeps its row and its receipt number; it is marked hidden_at with the reason
// below, and the live views (schema.sql: live_donations, live_people) leave it out. A donor whose every gift is
// hidden this way is hidden too; a donor who also gave elsewhere stays, with only the /donations gifts gone.
//
// NOW AND FROM NOW ON. It runs once when the server starts (everything already in DRM) and after every donor the
// website sync writes (upsertDonorSnapshot), so a new /donations gift is hidden the moment it arrives.
//
// UNDO. undoDonationsPageRule() - or scripts/undo-donations-page-rule.ts - turns the rule off (crm_settings
// hide_donations_pages = false) and clears exactly the rows this rule hid, nothing hidden by hand.

import pool from '../db/pool';

export const DONATIONS_PAGE_REASON = 'Given through the website /donations pages';
const SETTING = 'hide_donations_pages';

/** The gift's page is /donations or a page under it, however the site spelled it. */
export const onDonationsPage = (alias: string) =>
  `(lower(btrim(COALESCE(${alias}.source_page, ''), '/ ')) ~ '^donations(/|$)')`;

async function ruleOn(): Promise<boolean> {
  const r = await pool.query(`SELECT value FROM crm_settings WHERE key = $1`, [SETTING]);
  return r.rows[0] ? r.rows[0].value !== false : true;
}

/** Hide the /donations gifts (and donors who have nothing else). personIds narrows it to those donors. */
export async function applyDonationsPageRule(personIds?: string[]): Promise<{ donations: number; people: number }> {
  if (!(await ruleOn())) return { donations: 0, people: 0 };
  const only = personIds ? `AND d.person_id = ANY($2::uuid[])` : '';
  const onlyP = personIds ? `AND p.id = ANY($2::uuid[])` : '';
  const args = personIds ? [DONATIONS_PAGE_REASON, personIds] : [DONATIONS_PAGE_REASON];
  const d = await pool.query(
    `UPDATE donations d SET hidden_at = NOW(), hidden_reason = $1
      WHERE d.hidden_at IS NULL AND ${onDonationsPage('d')} ${only}`,
    args
  );
  const p = await pool.query(
    `UPDATE people p SET hidden_at = NOW(), hidden_reason = $1
      WHERE p.hidden_at IS NULL ${onlyP}
        AND EXISTS (SELECT 1 FROM donations x WHERE x.person_id = p.id AND x.hidden_reason = $1)
        AND NOT EXISTS (SELECT 1 FROM donations x WHERE x.person_id = p.id AND x.hidden_at IS NULL)`,
    args
  );
  // A donor this rule hid who has since given through another page is a donor again (with only that gift).
  await pool.query(
    `UPDATE people p SET hidden_at = NULL, hidden_reason = NULL
      WHERE p.hidden_reason = $1 ${onlyP}
        AND EXISTS (SELECT 1 FROM donations x WHERE x.person_id = p.id AND x.hidden_at IS NULL)`,
    args
  );
  return { donations: d.rowCount ?? 0, people: p.rowCount ?? 0 };
}

/* ------------------------------------------------------------ found by search
   The Donations and Donors screens leave these out - until someone searches a name or number. Then they are
   found, marked "From /donations page". These give the tables to read from: the live views normally, and with a
   search the rows hidden by this rule as well (never anything hidden by hand). */
export const donationsSource = (searching: boolean) =>
  searching ? `(SELECT * FROM donations WHERE hidden_at IS NULL OR hidden_reason = '${DONATIONS_PAGE_REASON}')` : 'live_donations';
export const peopleSource = (searching: boolean) =>
  searching ? `(SELECT * FROM people WHERE hidden_at IS NULL OR hidden_reason = '${DONATIONS_PAGE_REASON}')` : 'live_people';
/** A donor's own gifts as their profile shows them: everything but what was hidden by hand. */
export const profileDonations = donationsSource(true);

/** Bring everything this rule hid back, and stop it hiding new gifts. Anything hidden by hand stays hidden. */
export async function undoDonationsPageRule(): Promise<{ donations: number; people: number }> {
  await pool.query(
    `INSERT INTO crm_settings (key, value) VALUES ($1, 'false'::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = 'false'::jsonb, updated_at = NOW()`,
    [SETTING]
  );
  const d = await pool.query(`UPDATE donations SET hidden_at = NULL, hidden_reason = NULL WHERE hidden_reason = $1`, [DONATIONS_PAGE_REASON]);
  const p = await pool.query(`UPDATE people SET hidden_at = NULL, hidden_reason = NULL WHERE hidden_reason = $1`, [DONATIONS_PAGE_REASON]);
  return { donations: d.rowCount ?? 0, people: p.rowCount ?? 0 };
}
