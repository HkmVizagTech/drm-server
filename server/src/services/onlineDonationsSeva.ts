// Seva category 24 "Online Donations" and its four sub sevas.
//
// In DCC these four are one group, Seva Category ID 24, and the picker's second drop-down
// (Seva) lists a catalog row per sub category, each with its own code. So each is a catalog
// row with sub_category_id = the id below and NO sub code. DCC then gets, per seva:
// category 24, sub category = the id, and the Seva Code text (dccSevaOf falls back to the
// code when there is no sub code id).
//
// This puts the four rows in that shape. It is safe to run any number of times:
//   - a row that is missing is added;
//   - a row that is there (same account and sub category id) is UPDATED to the right
//     category / name / code, never deleted, so receipts and payments that point at it stay
//     pointed at it and now show the new category;
//   - a row that already says exactly this is not touched (updated_at stays);
//   - is_active is never changed (an admin may have switched one off on purpose).
// If production does not look the way this expects, it changes NOTHING and says why.

import pool from '../db/pool';

type Db = { query: (sql: string, values?: unknown[]) => Promise<{ rowCount: number | null; rows: any[] }> };

export const ONLINE_CATEGORY = { id: 24, name: 'Online Donations' } as const;
export const ONLINE_SEVAS = [
  { subCategoryId: 115, name: 'Annadana Seva OL', code: 'ANOL' },
  { subCategoryId: 116, name: 'Gau Seva OL', code: 'GSOL' },
  { subCategoryId: 117, name: 'Square Feet Seva OL', code: 'SFOL' },
  { subCategoryId: 119, name: 'Mandir Nirman Seva OL', code: 'MNOL' },
  { subCategoryId: 128, name: 'Brick Seva OL', code: 'BSOL' },
] as const;

export interface OnlineDonationsResult {
  applied: boolean;
  inserted: string[];
  updated: { seva: string; changes: string[] }[];
  unchanged: string[];
  /** Reasons nothing was changed. Non-empty means the catalog was left exactly as it was. */
  problems: string[];
  /** Things worth a look that did not stop the change. */
  notices: string[];
}

export async function applyOnlineDonations(db: Db = pool, opts: { apply?: boolean } = {}): Promise<OnlineDonationsResult> {
  const apply = opts.apply !== false;
  const out: OnlineDonationsResult = { applied: false, inserted: [], updated: [], unchanged: [], problems: [], notices: [] };
  const ids = ONLINE_SEVAS.map((s) => s.subCategoryId);

  const mine = await db.query(`SELECT * FROM seva_catalog WHERE account_type = 'HKMI' AND sub_category_id = ANY($1::int[])`, [ids]);
  const byId = new Map<number, any[]>();
  for (const r of mine.rows) byId.set(r.sub_category_id, [...(byId.get(r.sub_category_id) ?? []), r]);

  // Guards: stop rather than guess.
  for (const s of ONLINE_SEVAS) {
    const rows = byId.get(s.subCategoryId) ?? [];
    if (rows.some((r) => r.sub_code_id !== null || r.sub_code !== null)) {
      out.problems.push(`Sub category ${s.subCategoryId} already exists WITH a sub code (${rows.map((r) => r.sub_code).join(', ')}); it is not the flat "${s.name}" shape. Look at it first.`);
    }
  }
  const cat = await db.query(
    `SELECT category, category_id, sub_category_id, sub_category FROM seva_catalog
      WHERE account_type = 'HKMI' AND (category_id = $1 OR lower(category) = lower($2))`,
    [ONLINE_CATEGORY.id, ONLINE_CATEGORY.name]
  );
  for (const r of cat.rows) {
    if (r.category_id === ONLINE_CATEGORY.id && r.category !== ONLINE_CATEGORY.name && !ids.includes(r.sub_category_id)) {
      out.problems.push(`Category ID ${ONLINE_CATEGORY.id} is already "${r.category}" (holding "${r.sub_category}", sub category ${r.sub_category_id}). The picker would merge it with Online Donations.`);
    }
    if (r.category_id !== ONLINE_CATEGORY.id && r.category.toLowerCase() === ONLINE_CATEGORY.name.toLowerCase()) {
      out.problems.push(`A category named "${r.category}" already exists with ID ${r.category_id}, not ${ONLINE_CATEGORY.id}.`);
    }
  }
  // Other "OL" rows under other ids: reported, never touched.
  const lookalike = await db.query(
    `SELECT category, category_id, sub_category, sub_category_id, sub_code FROM seva_catalog
      WHERE account_type = 'HKMI' AND NOT (sub_category_id = ANY($1::int[]))
        AND (sub_category ~* ' OL$' OR sub_code ~* ' OL$' OR category ~* ' OL$')`,
    [ids]
  );
  for (const r of lookalike.rows) {
    out.notices.push(`Another "OL" row is not part of this change: ${r.category} (${r.category_id}) > ${r.sub_category} (${r.sub_category_id})${r.sub_code ? ' > ' + r.sub_code : ''}.`);
  }
  if (out.problems.length) return out;

  for (const s of ONLINE_SEVAS) {
    const cur = (byId.get(s.subCategoryId) ?? [])[0];
    if (!cur) {
      out.inserted.push(s.name);
      if (apply) {
        await db.query(
          `INSERT INTO seva_catalog (account_type, category, category_id, code, sub_category, sub_category_id, sub_code, sub_code_id, is_active, source)
           VALUES ('HKMI', $1, $2, $3, $4, $5, NULL, NULL, TRUE, 'manual')
           ON CONFLICT (account_type, sub_category_id, COALESCE(sub_code_id, 0)) DO NOTHING`,
          [ONLINE_CATEGORY.name, ONLINE_CATEGORY.id, s.code, s.name, s.subCategoryId]
        );
      }
      continue;
    }
    const changes: string[] = [];
    if (cur.category !== ONLINE_CATEGORY.name) changes.push(`category "${cur.category}" -> "${ONLINE_CATEGORY.name}"`);
    if (cur.category_id !== ONLINE_CATEGORY.id) changes.push(`category id ${cur.category_id} -> ${ONLINE_CATEGORY.id}`);
    if (cur.sub_category !== s.name) changes.push(`name "${cur.sub_category}" -> "${s.name}"`);
    if (cur.code !== s.code) changes.push(`code "${cur.code}" -> "${s.code}"`);
    if (!cur.is_active) out.notices.push(`"${s.name}" is switched off, so it is not offered. This change leaves that as it is.`);
    if (!changes.length) {
      out.unchanged.push(s.name);
      continue;
    }
    out.updated.push({ seva: s.name, changes });
    if (apply) {
      await db.query(
        `UPDATE seva_catalog SET category = $2, category_id = $3, code = $4, sub_category = $5, updated_at = NOW() WHERE id = $1`,
        [cur.id, ONLINE_CATEGORY.name, ONLINE_CATEGORY.id, s.code, s.name]
      );
    }
  }
  out.applied = apply;
  return out;
}
