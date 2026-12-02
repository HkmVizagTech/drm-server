// A devotee's day in the field: check in where they are, check out with what they did.
//
//   GET  /api/devotee/visits            the open visit (if any), today's totals, the latest visits
//   POST /api/devotee/visits/check-in   { lat, lng, accuracy? }
//   POST /api/devotee/visits/check-out  { lat, lng, accuracy?, people_met, donations_amount, progress? }
//   PATCH /api/devotee/visits/:id/details  { people_met, donations_amount, progress? }  after an automatic visit
//
// Automatic visits (leaving and returning to the temple) are made by the Android app through
// /api/app/visits/auto - see services/autoVisits.ts.
//
// The phone's location is required both times - that is the point of a check-in - and is saved
// with the visit so the branch admin can open it on a map. One visit is open at a time; the
// database refuses a second, so a double tap on Check in cannot start two.

import { Router, type Request, type Response } from 'express';
import pool from '../db/pool';
import { authenticate } from '../middleware/auth';
import { APP_TIMEZONE } from '../bootTimezone';
import { closeStaleAuto, geofenceFor } from '../services/autoVisits';

const router = Router();
const TZ = `'${APP_TIMEZONE}'`;
const TODAY_START = `(date_trunc('day', NOW() AT TIME ZONE ${TZ}) AT TIME ZONE ${TZ})`;

const VISIT_COLS = `
  v.id, v.branch, v.checked_in_at, v.in_lat, v.in_lng, v.in_accuracy, v.checked_out_at, v.out_lat, v.out_lng,
  v.out_accuracy, v.people_met, v.donations_amount::float8 AS donations_amount, v.progress, v.auto, v.no_return`;

/** The signed-in devotee's row, or a plain refusal. */
async function devoteeOf(req: Request, res: Response): Promise<{ id: string; branch: string } | null> {
  if (req.user?.role !== 'devotee') {
    res.status(403).json({ error: 'This part of DRM is for devotees only.' });
    return null;
  }
  const d = await pool.query(`SELECT id, branch FROM devotees WHERE user_id = $1 AND active`, [req.user.userId]);
  if (!d.rows.length) {
    res.status(403).json({ error: 'Your devotee access has been switched off. Please contact the temple office.' });
    return null;
  }
  return d.rows[0] as { id: string; branch: string };
}

interface Where {
  lat: number;
  lng: number;
  accuracy: number | null;
}

/** The location the phone sent, or why it is not usable. */
function whereFrom(body: Record<string, unknown>): Where | string {
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (body.lat == null || body.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return 'We could not get your location. Allow location for this site and try again.';
  }
  const acc = Number(body.accuracy);
  return { lat, lng, accuracy: Number.isFinite(acc) && acc >= 0 ? acc : null };
}

const fail = (res: Response, name: string, err: unknown) => {
  console.error(`devoteeVisits.${name} error:`, err);
  if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.' });
};

router.get('/', authenticate, async (req, res) => {
  try {
    const dev = await devoteeOf(req, res);
    if (!dev) return;
    await closeStaleAuto(dev.id);
    const open = await pool.query(`SELECT ${VISIT_COLS} FROM devotee_visits v WHERE v.devotee_id = $1 AND v.checked_out_at IS NULL`, [dev.id]);
    const recent = await pool.query(
      `SELECT ${VISIT_COLS} FROM devotee_visits v WHERE v.devotee_id = $1 ORDER BY v.checked_in_at DESC LIMIT 15`,
      [dev.id]
    );
    const today = await pool.query(
      `SELECT COUNT(*)::int AS visits,
              COALESCE(SUM(people_met), 0)::int AS people_met,
              COALESCE(SUM(donations_amount), 0)::float8 AS donations_amount,
              COALESCE(SUM(EXTRACT(EPOCH FROM (COALESCE(checked_out_at, NOW()) - checked_in_at))), 0)::int AS seconds
         FROM devotee_visits WHERE devotee_id = $1 AND checked_in_at >= ${TODAY_START}`,
      [dev.id]
    );
    res.json({ open: open.rows[0] ?? null, today: today.rows[0], recent: recent.rows, branch: dev.branch });
  } catch (err) {
    fail(res, 'list', err);
  }
});

router.post('/check-in', authenticate, async (req, res) => {
  try {
    const dev = await devoteeOf(req, res);
    if (!dev) return;
    const at = whereFrom(req.body ?? {});
    if (typeof at === 'string') return res.status(400).json({ error: at });
    try {
      const r = await pool.query(
        `INSERT INTO devotee_visits (devotee_id, branch, in_lat, in_lng, in_accuracy)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, branch, checked_in_at, in_lat, in_lng, in_accuracy, checked_out_at, people_met,
                   donations_amount::float8 AS donations_amount, progress`,
        [dev.id, dev.branch, at.lat, at.lng, at.accuracy]
      );
      res.status(201).json({ visit: r.rows[0] });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return res.status(409).json({ error: 'You are already checked in. Check out first.' });
      }
      throw err;
    }
  } catch (err) {
    fail(res, 'check-in', err);
  }
});

router.post('/check-out', authenticate, async (req, res) => {
  try {
    const dev = await devoteeOf(req, res);
    if (!dev) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const at = whereFrom(body);
    if (typeof at === 'string') return res.status(400).json({ error: at });

    const met = body.people_met === '' || body.people_met == null ? 0 : Number(body.people_met);
    if (!Number.isInteger(met) || met < 0 || met > 5000) return res.status(400).json({ error: 'Enter how many people you met (a whole number).' });
    const money = body.donations_amount === '' || body.donations_amount == null ? 0 : Number(body.donations_amount);
    if (!Number.isFinite(money) || money < 0 || money > 100000000) return res.status(400).json({ error: 'Enter the donations collected as an amount, or 0.' });
    const progress = String(body.progress ?? '').trim().slice(0, 2000) || null;

    const r = await pool.query(
      `UPDATE devotee_visits
          SET checked_out_at = NOW(), out_lat = $2, out_lng = $3, out_accuracy = $4,
              people_met = $5, donations_amount = $6, progress = $7
        WHERE devotee_id = $1 AND checked_out_at IS NULL
        RETURNING id, branch, checked_in_at, in_lat, in_lng, in_accuracy, checked_out_at, out_lat, out_lng, out_accuracy,
                  people_met, donations_amount::float8 AS donations_amount, progress`,
      [dev.id, at.lat, at.lng, at.accuracy, met, money, progress]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'You are not checked in.' });
    res.json({ visit: r.rows[0] });
  } catch (err) {
    fail(res, 'check-out', err);
  }
});

// Where the temple is for this devotee's branch: the app watches that circle. enabled is false until pinned.
router.get('/geofence', authenticate, async (req, res) => {
  try {
    const dev = await devoteeOf(req, res);
    if (!dev) return;
    res.json(await geofenceFor(req.user!.userId));
  } catch (err) {
    fail(res, 'geofence', err);
  }
});

// What the trip brought, added afterwards: an automatic visit ends by itself, so the devotee fills
// these in later. Only their own finished visit, and only these three fields.
router.patch('/:id/details', authenticate, async (req, res) => {
  try {
    const dev = await devoteeOf(req, res);
    if (!dev) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const met = body.people_met === '' || body.people_met == null ? 0 : Number(body.people_met);
    if (!Number.isInteger(met) || met < 0 || met > 5000) return res.status(400).json({ error: 'Enter how many people you met (a whole number).' });
    const money = body.donations_amount === '' || body.donations_amount == null ? 0 : Number(body.donations_amount);
    if (!Number.isFinite(money) || money < 0 || money > 100000000) return res.status(400).json({ error: 'Enter the donations collected as an amount, or 0.' });
    const progress = String(body.progress ?? '').trim().slice(0, 2000) || null;
    const r = await pool.query(
      `UPDATE devotee_visits SET people_met = $3, donations_amount = $4, progress = $5
        WHERE id::text = $1 AND devotee_id = $2 AND checked_out_at IS NOT NULL
        RETURNING id`,
      [String(req.params.id), dev.id, met, money, progress]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'That visit was not found, or it has not ended yet.' });
    res.json({ ok: true });
  } catch (err) {
    fail(res, 'details', err);
  }
});

export default router;
