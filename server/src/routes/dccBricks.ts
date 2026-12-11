// Brick print records filed by DCC's backend: one record or many in one call, each filed under the devotee
// whose code it carries, so it sits in that devotee's portal (and the admin and team see every one on the Seva wall).
//
//   POST /api/integrations/dcc/bricks        header  X-Api-Key: <DCC_BRICK_API_KEY>   (or Authorization: Bearer)
//   body: one record, an array of records, or { "records": [ ... ] }  (500 at most)
//   record: { name, phone, receipt_number, devotee_code, amount, seva, print_name? }
//     name           the donor's name
//     print_name     the name to print on the brick; the donor's name when not sent
//     seva           brick | square | mandir  (words like "Brick seva" or "Square foot" are understood)
//     devotee_code   the devotee's code as DRM holds it (not case sensitive)
//
// Every record is judged on its own: a bad one never blocks the others. The answer lists each record, in order, as
// added, duplicate (the receipt number or the same record is already in DRM - safe to send again) or error.

import { Router } from 'express';
import { timingSafeEqual } from 'crypto';
import pool from '../db/pool';
import { cleanRecord, devoteeAccount, duplicateOf, insertRecord, logEvent } from './sevaWall';

const router = Router();
const MAX_RECORDS = 500;

function keyOk(given: string): boolean {
  const want = process.env.DCC_BRICK_API_KEY?.trim();
  if (!want || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The active devotee holding this code (a devotee's code field can list several, comma separated). */
async function devoteeByCode(code: string): Promise<{ id?: string; error?: string }> {
  const r = await pool.query(
    `SELECT id FROM devotees d
      WHERE d.active AND EXISTS (SELECT 1 FROM unnest(string_to_array(d.code, ',')) c WHERE upper(btrim(c)) = upper($1))`,
    [code]
  );
  if (!r.rowCount) return { error: `no active devotee has the code ${code}` };
  if (r.rowCount > 1) return { error: `more than one devotee has the code ${code}; ask the temple to fix it` };
  return { id: String(r.rows[0].id) };
}

type Result = { index: number; status: 'added' | 'duplicate' | 'error'; ref?: string; error?: string; note?: string };

async function fileOne(raw: Record<string, unknown>, index: number): Promise<Result> {
  const code = String(raw.devotee_code ?? '').trim();
  if (!code) return { index, status: 'error', error: 'devotee_code is required' };
  const donor = String(raw.name ?? '').trim();
  const cleaned = cleanRecord({
    donor_name: donor,
    honoree_name: String(raw.print_name ?? '').trim() || donor,
    phone: raw.phone,
    amount: raw.amount,
    receipt_number: raw.receipt_number,
    kind: raw.seva ?? 'brick',
    priority: 'medium',
  });
  if (!cleaned.record) return { index, status: 'error', error: cleaned.error };
  const dev = await devoteeByCode(code);
  if (!dev.id) return { index, status: 'error', error: dev.error };
  const owner = await devoteeAccount(dev.id);
  if (owner.error || !owner.userId) return { index, status: 'error', error: owner.error ?? 'could not find the devotee account' };

  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const why = await duplicateOf(conn, cleaned.record, { againstDonations: false });
    if (why) {
      await conn.query('ROLLBACK');
      return { index, status: 'duplicate', note: `ignored: ${why}` };
    }
    const ref = await insertRecord(conn, cleaned.record, owner.userId);
    await logEvent(conn, ref, 'dcc_added', undefined, `Filed by DCC for devotee code ${code}`);
    await conn.query('COMMIT');
    return { index, status: 'added', ref };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined);
    if ((err as { code?: string }).code === '23505') return { index, status: 'duplicate', note: 'ignored: that receipt number is already on the wall' };
    console.error('dcc bricks error:', (err as Error).message);
    return { index, status: 'error', error: 'could not save this record' };
  } finally {
    conn.release();
  }
}

router.post('/', async (req, res) => {
  if (!process.env.DCC_BRICK_API_KEY?.trim()) return res.status(503).json({ error: 'This API is not switched on yet.' });
  const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!keyOk(String(req.headers['x-api-key'] ?? '') || bearer)) return res.status(401).json({ error: 'Wrong or missing API key.' });

  const body = req.body;
  const list: unknown[] = Array.isArray(body) ? body : Array.isArray(body?.records) ? body.records : body && typeof body === 'object' ? [body] : [];
  if (!list.length) return res.status(400).json({ error: 'Send one record, an array of records, or { "records": [...] }.' });
  if (list.length > MAX_RECORDS) return res.status(400).json({ error: `Send ${MAX_RECORDS} records or fewer at a time.` });

  const results: Result[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    results.push(item && typeof item === 'object' ? await fileOne(item as Record<string, unknown>, i) : { index: i, status: 'error', error: 'not a record' });
  }
  const count = (s: Result['status']) => results.filter((r) => r.status === s).length;
  const added = count('added');
  const duplicates = count('duplicate');
  res.status(added + duplicates === 0 ? 422 : 200).json({ received: list.length, added, duplicates, failed: count('error'), results });
});

export default router;
