// The people who look after the devotees: the admin (all branches) and each branch's own admin.
//
//   GET   /api/devotee-team/branches
//   PATCH /api/devotee-team/branches/:code                admin only: switch brick records / receipts on or off for a branch
//   GET   /api/devotee-team/overview?branch&from&to      per devotee: visits, hours, people met, donations, leads
//   GET   /api/devotee-team/visits?branch&devotee&from&to  every visit, with where it started and ended
//   GET   /api/devotee-team/devotees?branch&search
//   POST  /api/devotee-team/devotees                      add a devotee (name, phone, branch ...)
//   PATCH /api/devotee-team/devotees/:id                  rename, move branch, switch on/off
//   GET/POST/PATCH /api/devotee-team/branch-admins        admin only: who runs which branch
//
// A branch admin is held to their own branch here, whatever the screen asks for: the branch is read
// from their account, never from the request. An admin may ask for one branch or for all.
//
// Three kinds of people reach this: the admin, a branch admin (a login of their own), and a devotee the
// admin has made admin of a branch (devotees.manages_branch) - who keep their devotee app as well.

import bcrypt from 'bcryptjs';
import { Router, type NextFunction, type Request, type Response } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { APP_TIMEZONE, istDate } from '../bootTimezone';
import { closeStaleAuto } from '../services/autoVisits';

const router = Router();
const TZ = `'${APP_TIMEZONE}'`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.use(authenticate);

declare module 'express-serve-static-core' {
  interface Request {
    /** The one branch this request is held to; null for an admin looking at all of them. */
    teamBranch?: string | null;
    /** True when the request is held to one branch (a branch admin, or a devotee who administers one). */
    teamLocked?: boolean;
  }
}

/** Work out which branch this request may see, once, before any route runs. */
router.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const role = req.user!.role;
    if (role === 'branch_admin') {
      const r = await pool.query(`SELECT branch FROM users WHERE id = $1 AND COALESCE(active, true)`, [req.user!.userId]);
      const branch = r.rows[0]?.branch as string | null | undefined;
      if (!branch) return res.status(403).json({ error: 'No branch is set for your account. Ask the temple office.' });
      req.teamBranch = branch;
      req.teamLocked = true;
    } else if (role === 'devotee') {
      const r = await pool.query(`SELECT manages_branch FROM devotees WHERE user_id = $1 AND active`, [req.user!.userId]);
      const branch = r.rows[0]?.manages_branch as string | null | undefined;
      if (!branch) return res.status(403).json({ error: 'This part of DRM is for the temple team.' });
      req.teamBranch = branch;
      req.teamLocked = true;
    } else if (role === 'admin') {
      req.teamLocked = false;
      const asked = String(req.query.branch ?? '').trim();
      req.teamBranch = asked && asked !== 'all' ? asked : null;
    } else {
      return res.status(403).json({ error: 'This part of DRM is for the temple team.' });
    }
    next();
  } catch (err) {
    console.error('devoteeTeam.scope error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

const fail = (res: Response, name: string, err: unknown) => {
  console.error(`devoteeTeam.${name} error:`, err);
  if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.' });
};

/** from / to as IST days; the default is today. `to` is inclusive. */
function range(req: Request): { from: string; to: string } {
  const today = istDate();
  const f = String(req.query.from ?? '');
  const t = String(req.query.to ?? '');
  const from = DATE_RE.test(f) ? f : today;
  const to = DATE_RE.test(t) ? t : from > today ? from : today;
  return from <= to ? { from, to } : { from: to, to: from };
}

const phoneOf = (raw: unknown) => String(raw ?? '').replace(/\D/g, '').slice(-10);

async function knownBranch(code: unknown): Promise<string | null> {
  const c = String(code ?? '').trim();
  if (!c) return null;
  const r = await pool.query(`SELECT code FROM branches WHERE code = $1`, [c]);
  return r.rows[0]?.code ?? null;
}

/** A devotee, only if this person may manage them. */
async function devoteeInScope(req: Request, id: string) {
  if (!UUID_RE.test(id)) return null;
  const r = await pool.query(`SELECT id, branch FROM devotees WHERE id = $1`, [id]);
  const d = r.rows[0] as { id: string; branch: string } | undefined;
  if (!d) return null;
  if (req.teamBranch && d.branch !== req.teamBranch) return null;
  return d;
}

router.get('/branches', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT code, name, allow_bricks, allow_receipts, temple_lat, temple_lng, temple_radius_m FROM branches ${req.teamLocked ? 'WHERE code = $1' : ''} ORDER BY sort_order`,
      req.teamLocked ? [req.teamBranch] : []
    );
    // A branch admin sees only their own branch's switches, but may transfer a devotee to any branch, so the
    // names of all of them come too (names only).
    const all = await pool.query(`SELECT code, name FROM branches ORDER BY sort_order`);
    res.json({ branches: r.rows, locked: !!req.teamLocked, all_branches: all.rows });
  } catch (err) {
    fail(res, 'branches', err);
  }
});

// What a branch's devotees may do (add brick records, raise receipts) and where its temple is. Admin only.
// The temple's pin may also be set by the branch's own admin (a branch admin, or a devotee made admin of the
// branch) - for their branch only. The two switches stay with the admin.
router.patch('/branches/:code', async (req, res) => {
  try {
    if (req.teamLocked) {
      if (String(req.params.code) !== req.teamBranch) return res.status(403).json({ error: 'You can set the temple location only for your own branch.' });
      if (req.body?.allow_bricks !== undefined || req.body?.allow_receipts !== undefined) {
        return res.status(403).json({ error: 'Only the temple admin can switch brick records and receipts.' });
      }
    }
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const col of ['allow_bricks', 'allow_receipts'] as const) {
      if (req.body?.[col] !== undefined) {
        vals.push(!!req.body[col]);
        sets.push(`${col} = $${vals.length}`);
      }
    }
    // The temple's pin and radius, which the app watches for automatic check-in / check-out. null clears the pin.
    if (req.body?.temple_lat !== undefined || req.body?.temple_lng !== undefined) {
      const clear = req.body.temple_lat === null && req.body.temple_lng === null;
      const lat = Number(req.body.temple_lat);
      const lng = Number(req.body.temple_lng);
      if (!clear && (req.body.temple_lat == null || req.body.temple_lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)) {
        return res.status(400).json({ error: 'Enter the temple location as a latitude and a longitude.' });
      }
      vals.push(clear ? null : lat);
      sets.push(`temple_lat = $${vals.length}`);
      vals.push(clear ? null : lng);
      sets.push(`temple_lng = $${vals.length}`);
    }
    if (req.body?.temple_radius_m !== undefined) {
      const m = Number(req.body.temple_radius_m);
      if (!Number.isInteger(m) || m < 50 || m > 2000) return res.status(400).json({ error: 'The temple radius must be between 50 and 2000 metres.' });
      vals.push(m);
      sets.push(`temple_radius_m = $${vals.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    vals.push(String(req.params.code));
    const r = await pool.query(
      `UPDATE branches SET ${sets.join(', ')} WHERE code = $${vals.length} RETURNING code, name, allow_bricks, allow_receipts, temple_lat, temple_lng, temple_radius_m`,
      vals
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Unknown branch.' });
    res.json({ branch: r.rows[0] });
  } catch (err) {
    fail(res, 'edit-branch', err);
  }
});

router.get('/overview', async (req, res) => {
  try {
    const { from, to } = range(req);
    await closeStaleAuto();
    const r = await pool.query(
      `SELECT d.id, d.name, d.phone, d.branch, d.active,
              COALESCE(v.visits, 0)::int AS visits,
              COALESCE(v.seconds, 0)::int AS seconds,
              COALESCE(v.people_met, 0)::int AS people_met,
              COALESCE(v.donations, 0)::float8 AS donations,
              COALESCE(l.leads_added, 0)::int AS leads_added,
              COALESCE(rc.receipts, 0)::int AS receipts,
              COALESCE(rc.receipt_amount, 0)::float8 AS receipt_amount,
              v.last_in, o.open_since, o.in_lat, o.in_lng
         FROM devotees d
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS visits,
                  SUM(EXTRACT(EPOCH FROM (COALESCE(x.checked_out_at, NOW()) - x.checked_in_at))) AS seconds,
                  SUM(x.people_met) AS people_met, SUM(x.donations_amount) AS donations, MAX(x.checked_in_at) AS last_in
             FROM devotee_visits x
            WHERE x.devotee_id = d.id
              AND x.checked_in_at >= ($2::date::timestamp AT TIME ZONE ${TZ})
              AND x.checked_in_at < (($3::date + 1)::timestamp AT TIME ZONE ${TZ})
         ) v ON TRUE
         LEFT JOIN LATERAL (
           SELECT x.checked_in_at AS open_since, x.in_lat, x.in_lng FROM devotee_visits x
            WHERE x.devotee_id = d.id AND x.checked_out_at IS NULL
         ) o ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS leads_added FROM devotee_leads y
            WHERE y.owner_id = d.user_id
              AND y.created_at >= ($2::date::timestamp AT TIME ZONE ${TZ})
              AND y.created_at < (($3::date + 1)::timestamp AT TIME ZONE ${TZ})
         ) l ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS receipts, SUM(z.amount) AS receipt_amount FROM devotee_receipts z
            WHERE z.owner_id = d.user_id AND z.status = 'issued'
              AND z.created_at >= ($2::date::timestamp AT TIME ZONE ${TZ})
              AND z.created_at < (($3::date + 1)::timestamp AT TIME ZONE ${TZ})
         ) rc ON TRUE
        WHERE ($1::text IS NULL OR d.branch = $1)
        ORDER BY (o.open_since IS NOT NULL) DESC, COALESCE(v.donations, 0) DESC, d.name`,
      [req.teamBranch ?? null, from, to]
    );
    const rows = r.rows as { visits: number; seconds: number; people_met: number; donations: number; leads_added: number; receipt_amount: number; open_since: string | null; active: boolean }[];
    const totals = {
      devotees: rows.length,
      active_devotees: rows.filter((d) => d.visits > 0).length,
      checked_in_now: rows.filter((d) => d.open_since).length,
      visits: rows.reduce((s, d) => s + d.visits, 0),
      seconds: rows.reduce((s, d) => s + d.seconds, 0),
      people_met: rows.reduce((s, d) => s + d.people_met, 0),
      donations: rows.reduce((s, d) => s + d.donations, 0),
      leads_added: rows.reduce((s, d) => s + d.leads_added, 0),
      receipt_amount: rows.reduce((s, d) => s + d.receipt_amount, 0),
    };
    res.json({ from, to, branch: req.teamBranch ?? null, totals, devotees: r.rows });
  } catch (err) {
    fail(res, 'overview', err);
  }
});

router.get('/visits', async (req, res) => {
  try {
    const { from, to } = range(req);
    const devotee = String(req.query.devotee ?? '');
    await closeStaleAuto();
    const r = await pool.query(
      `SELECT v.id, v.devotee_id, d.name AS devotee_name, d.phone, v.branch, v.checked_in_at, v.in_lat, v.in_lng, v.in_accuracy,
              v.checked_out_at, v.out_lat, v.out_lng, v.out_accuracy, v.auto, v.no_return, v.people_met,
              v.donations_amount::float8 AS donations_amount, v.progress
         FROM devotee_visits v JOIN devotees d ON d.id = v.devotee_id
        WHERE ($1::text IS NULL OR v.branch = $1)
          AND ($4::uuid IS NULL OR v.devotee_id = $4::uuid)
          AND v.checked_in_at >= ($2::date::timestamp AT TIME ZONE ${TZ})
          AND v.checked_in_at < (($3::date + 1)::timestamp AT TIME ZONE ${TZ})
        ORDER BY v.checked_in_at DESC
        LIMIT 500`,
      [req.teamBranch ?? null, from, to, UUID_RE.test(devotee) ? devotee : null]
    );
    res.json({ from, to, visits: r.rows });
  } catch (err) {
    fail(res, 'visits', err);
  }
});

router.get('/devotees', async (req, res) => {
  try {
    const search = String(req.query.search ?? '').trim();
    const r = await pool.query(
      `SELECT d.id, d.name, d.phone, d.code, d.email, d.branch, d.active, d.manages_branch, d.created_at,
              (d.user_id IS NOT NULL) AS has_signed_in,
              (SELECT COUNT(*)::int FROM devotee_leads l WHERE l.owner_id = d.user_id) AS leads,
              EXISTS (SELECT 1 FROM devotee_visits v WHERE v.devotee_id = d.id AND v.checked_out_at IS NULL) AS checked_in
         FROM devotees d
        WHERE ($1::text IS NULL OR d.branch = $1)
          AND ($2 = '' OR d.name ILIKE '%' || $2 || '%' OR d.phone LIKE '%' || $2 || '%')
        ORDER BY d.active DESC, d.name
        LIMIT 1000`,
      [req.teamBranch ?? null, search]
    );
    res.json({ devotees: r.rows });
  } catch (err) {
    fail(res, 'devotees', err);
  }
});

const metres = (aLat: number, aLng: number, bLat: number, bLng: number) => {
  const R = 6371000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
};

/** Where the phone last said it was, and whether that is inside the temple's circle. */
async function liveOf(devoteeId: string, temple: { lat: number | null; lng: number | null; radius: number }) {
  const r = await pool.query(`SELECT lat, lng, accuracy, recorded_at, received_at FROM devotee_locations WHERE devotee_id = $1`, [devoteeId]);
  const l = r.rows[0] as { lat: number; lng: number; accuracy: number | null; recorded_at: string; received_at: string } | undefined;
  if (!l) return null;
  const away = temple.lat != null && temple.lng != null ? metres(l.lat, l.lng, temple.lat, temple.lng) : null;
  return { ...l, metres_from_temple: away, inside: away == null ? null : away <= temple.radius };
}

// One devotee, end to end: who they are, where they are now, their visits (automatic check-in / check-out),
// and everything they added - leads with their addresses, receipts and brick records.
router.get('/devotees/:id/detail', async (req, res) => {
  try {
    const d = await devoteeInScope(req, String(req.params.id));
    if (!d) return res.status(404).json({ error: 'That devotee is not on your list.' });
    await closeStaleAuto();
    const p = (
      await pool.query(
        `SELECT d.id, d.name, d.phone, d.code, d.email, d.branch, b.name AS branch_name, d.active, d.manages_branch, d.created_at,
                d.user_id, (d.user_id IS NOT NULL) AS has_signed_in,
                b.temple_lat AS lat, b.temple_lng AS lng, b.temple_radius_m AS radius
           FROM devotees d JOIN branches b ON b.code = d.branch WHERE d.id = $1`,
        [d.id]
      )
    ).rows[0];
    const owner = p.user_id as string | null;
    const [live, visits, leads, receipts, bricks, activities, device] = await Promise.all([
      liveOf(d.id, { lat: p.lat, lng: p.lng, radius: p.radius }),
      pool.query(
        `SELECT id, checked_in_at, in_lat, in_lng, in_accuracy, checked_out_at, returning_at, out_lat, out_lng, out_accuracy, auto, no_return,
                people_met, donations_amount::float8 AS donations_amount, progress
           FROM devotee_visits WHERE devotee_id = $1 ORDER BY checked_in_at DESC LIMIT 400`,
        [d.id]
      ),
      owner
        ? pool.query(
            `SELECT id, name, phone, alt_phone, email, status, priority, interest, address_line, area, city, pincode, landmark,
                    latitude, longitude, notes, total_donated::float8 AS total_donated, created_at, last_contacted_at
               FROM devotee_leads WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1500`,
            [owner]
          )
        : { rows: [] },
      owner
        ? pool.query(
            `SELECT id, donor_name, donor_mobile, seva_name, amount::float8 AS amount, payment_mode, receipt_number, paid_on, created_at
               FROM devotee_receipts WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 200`,
            [owner]
          )
        : { rows: [] },
      owner
        ? pool.query(
            `SELECT id AS ref, donor_name, honoree_name, phone, amount::float8 AS amount, receipt_number, kind::text AS kind,
                    status::text AS status, created_at
               FROM seva_wall_items WHERE created_by = $1 ORDER BY created_at DESC LIMIT 200`,
            [owner]
          )
        : { rows: [] },
      owner
        ? pool.query(
            `SELECT a.id, a.lead_id, l.name AS lead_name, l.phone AS lead_phone, a.channel, a.outcome, a.note, a.amount::float8 AS amount, a.created_at
               FROM devotee_lead_activities a JOIN devotee_leads l ON l.id = a.lead_id
              WHERE a.owner_id = $1 ORDER BY a.created_at DESC LIMIT 1000`,
            [owner]
          )
        : { rows: [] },
      owner
        ? pool.query(`SELECT last_sync_at AS last_seen_at, app_version FROM app_devices WHERE user_id = $1 ORDER BY last_sync_at DESC NULLS LAST LIMIT 1`, [owner]).catch(() => ({ rows: [] }))
        : { rows: [] },
    ]);
    const { user_id: _u, lat, lng, radius, ...profile } = p;
    res.json({
      devotee: profile,
      temple: { lat, lng, radius_m: radius },
      live,
      checked_in: visits.rows.some((v: { checked_out_at: string | null }) => !v.checked_out_at),
      last_seen_at: device.rows[0]?.last_seen_at ?? null,
      app_version: device.rows[0]?.app_version ?? null,
      visits: visits.rows,
      leads: leads.rows,
      receipts: receipts.rows,
      bricks: bricks.rows,
      activities: activities.rows,
      maps_key: process.env.GOOGLE_MAPS_API_KEY?.trim() || null,
      map_id: process.env.GOOGLE_MAPS_MAP_ID?.trim() || null,
    });
  } catch (err) {
    fail(res, 'devotee-detail', err);
  }
});

/** Just the live point, for the page to refresh every few seconds. */
router.get('/devotees/:id/location', async (req, res) => {
  try {
    const d = await devoteeInScope(req, String(req.params.id));
    if (!d) return res.status(404).json({ error: 'That devotee is not on your list.' });
    const t = (await pool.query(`SELECT temple_lat AS lat, temple_lng AS lng, temple_radius_m AS radius FROM branches WHERE code = $1`, [d.branch])).rows[0];
    res.json({ live: await liveOf(d.id, t), checked_in: !!(await pool.query(`SELECT 1 FROM devotee_visits WHERE devotee_id = $1 AND checked_out_at IS NULL`, [d.id])).rowCount });
  } catch (err) {
    fail(res, 'devotee-location', err);
  }
});

router.post('/devotees', async (req, res) => {
  try {
    const name = String(req.body?.name ?? '').trim();
    const phone = phoneOf(req.body?.phone);
    if (!name) return res.status(400).json({ error: 'Enter the devotee’s name.' });
    if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a 10-digit WhatsApp number.' });
    const branch = req.teamBranch ?? (await knownBranch(req.body?.branch));
    if (!branch) return res.status(400).json({ error: 'Pick the branch this devotee belongs to.' });
    try {
      const r = await pool.query(
        `INSERT INTO devotees (name, phone, code, email, branch) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, phone, code, email, branch, active`,
        [name.slice(0, 160), phone, String(req.body?.code ?? '').trim().slice(0, 40) || null, String(req.body?.email ?? '').trim().slice(0, 160) || null, branch]
      );
      res.status(201).json({ devotee: r.rows[0] });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return res.status(409).json({ error: 'This number is already on the devotee list.' });
      throw err;
    }
  } catch (err) {
    fail(res, 'add-devotee', err);
  }
});

router.patch('/devotees/:id', async (req, res) => {
  try {
    const d = await devoteeInScope(req, String(req.params.id));
    if (!d) return res.status(404).json({ error: 'Devotee not found.' });
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (req.body?.name !== undefined) {
      const n = String(req.body.name).trim();
      if (!n) return res.status(400).json({ error: 'The name cannot be empty.' });
      set('name', n.slice(0, 160));
    }
    if (req.body?.code !== undefined) set('code', String(req.body.code).trim().slice(0, 40) || null);
    if (req.body?.active !== undefined) set('active', !!req.body.active);
    // Moving a devotee to another branch: the admin can move anyone; a branch admin can move a devotee out of
    // their own branch to any other (the devotee is in scope only while they are in the admin's branch, so
    // this is always "from mine to theirs"). Nobody transfers themselves, and a devotee does not take
    // admin rights with them to a branch.
    if (req.body?.branch !== undefined && String(req.body.branch) !== d.branch) {
      const b = await knownBranch(req.body.branch);
      if (!b) return res.status(400).json({ error: 'Unknown branch.' });
      if (req.teamLocked) {
        const self = await pool.query(`SELECT 1 FROM devotees WHERE id = $1 AND user_id = $2`, [d.id, req.user!.userId]);
        if (self.rows.length) return res.status(400).json({ error: 'You cannot transfer yourself. Ask the temple office.' });
        set('manages_branch', null);
      }
      set('branch', b);
    }
    // Only the admin makes a devotee the admin of a branch (or takes it away).
    if (req.body?.manages_branch !== undefined && req.user!.role === 'admin') {
      if (req.body.manages_branch === null || req.body.manages_branch === '') {
        set('manages_branch', null);
      } else {
        const m = await knownBranch(req.body.manages_branch);
        if (!m) return res.status(400).json({ error: 'Unknown branch.' });
        set('manages_branch', m);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    vals.push(d.id);
    const r = await pool.query(
      `UPDATE devotees SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING id, name, phone, code, email, branch, active, manages_branch`,
      vals
    );
    res.json({ devotee: r.rows[0] });
  } catch (err) {
    fail(res, 'edit-devotee', err);
  }
});

/* ------------------------------------------------------------- branch admins (admin only) */

router.get('/branch-admins', authorize('admin'), async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, name, email, branch, COALESCE(active, true) AS active, created_at
         FROM users WHERE role = 'branch_admin' ORDER BY branch, name`
    );
    // Admins who sign in with their WhatsApp number: devotees the admin made admin of a branch.
    const d = await pool.query(
      `SELECT id, name, phone, branch, manages_branch, active FROM devotees WHERE manages_branch IS NOT NULL ORDER BY manages_branch, name`
    );
    res.json({ admins: r.rows, devotee_admins: d.rows });
  } catch (err) {
    fail(res, 'branch-admins', err);
  }
});

router.post('/branch-admins', authorize('admin'), async (req, res) => {
  try {
    // The usual way: a name and a WhatsApp number. They sign in with a code sent there, like every devotee,
    // and get the branch panel as well as the devotee app. (A number already on the devotee list is
    // promoted; a new one is added to the branch.)
    if (req.body?.phone !== undefined) {
      const pname = String(req.body?.name ?? '').trim();
      const phone = phoneOf(req.body?.phone);
      const pbranch = await knownBranch(req.body?.branch);
      if (!pname) return res.status(400).json({ error: 'Enter a name.' });
      if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a 10-digit WhatsApp number.' });
      if (!pbranch) return res.status(400).json({ error: 'Pick the branch.' });
      const had = await pool.query(`SELECT id FROM devotees WHERE phone = $1`, [phone]);
      if (had.rows.length) {
        const u = await pool.query(
          `UPDATE devotees SET manages_branch = $2, active = TRUE, updated_at = NOW() WHERE id = $1
           RETURNING id, name, phone, branch, manages_branch, active`,
          [had.rows[0].id, pbranch]
        );
        return res.json({ admin: u.rows[0], existing: true });
      }
      const c = await pool.query(
        `INSERT INTO devotees (name, phone, branch, manages_branch) VALUES ($1, $2, $3, $3)
         RETURNING id, name, phone, branch, manages_branch, active`,
        [pname.slice(0, 160), phone, pbranch]
      );
      return res.status(201).json({ admin: c.rows[0], existing: false });
    }

    const name = String(req.body?.name ?? '').trim();
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    const branch = await knownBranch(req.body?.branch);
    if (!name) return res.status(400).json({ error: 'Enter a name.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid E-mail ID.' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    if (!branch) return res.status(400).json({ error: 'Pick the branch.' });
    try {
      const r = await pool.query(
        `INSERT INTO users (name, email, password_hash, role, branch, created_by) VALUES ($1, $2, $3, 'branch_admin', $4, $5)
         RETURNING id, name, email, branch`,
        [name, email, await bcrypt.hash(password, 10), branch, req.user!.userId]
      );
      res.status(201).json({ admin: r.rows[0] });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return res.status(409).json({ error: 'That E-mail ID is already used.' });
      throw err;
    }
  } catch (err) {
    fail(res, 'add-branch-admin', err);
  }
});

router.patch('/branch-admins/:id', authorize('admin'), async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return res.status(404).json({ error: 'Not found.' });
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (req.body?.active !== undefined) {
      vals.push(!!req.body.active);
      sets.push(`active = $${vals.length}`);
    }
    if (req.body?.branch !== undefined) {
      const b = await knownBranch(req.body.branch);
      if (!b) return res.status(400).json({ error: 'Unknown branch.' });
      vals.push(b);
      sets.push(`branch = $${vals.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    vals.push(id);
    const r = await pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length} AND role = 'branch_admin' RETURNING id, name, email, branch, COALESCE(active, true) AS active`,
      vals
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found.' });
    res.json({ admin: r.rows[0] });
  } catch (err) {
    fail(res, 'edit-branch-admin', err);
  }
});

export default router;
