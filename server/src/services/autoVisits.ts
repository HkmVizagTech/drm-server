// Automatic check-in and check-out, from the temple's circle.
//
// The admin pins each branch's temple (branches.temple_lat / temple_lng / temple_radius_m). The
// Android app watches that circle and reports two events for a linked devotee's phone:
//   exit  - the phone left the circle: a visit starts (check-in, at the exit point).
//   enter - the phone came back:       the visit ends  (check-out, at the return point).
// Each trip is its own visit. The rules, all kept here so the route stays thin:
//   - A trip shorter than MIN_AUTO_MINUTES is dropped: it is GPS drift at the gate, not a trip.
//   - Events are applied in time order and are safe to repeat: the phone retries when offline, and a
//     late retry must not start a visit that was already over.
//   - A manual visit (the Check in button) is never touched by an automatic event.
//   - An automatic visit that never came back is closed at the end of its own day, with no return
//     point, and flagged no_return, so the admin is not shown "Still in" for days.

import pool from '../db/pool';
import { APP_TIMEZONE } from '../bootTimezone';

const TZ = `'${APP_TIMEZONE}'`;

/** A trip shorter than this is not a visit. */
export const MIN_AUTO_MINUTES = 10;
/** After coming back, the phone must still be inside the circle this long before the visit is closed. */
export const RETURN_DWELL_MINUTES = 10;

export interface Geofence {
  enabled: boolean;
  branch: string;
  lat: number | null;
  lng: number | null;
  radius_m: number;
  min_minutes: number;
}

export interface AutoEvent {
  event: 'exit' | 'enter';
  lat: number;
  lng: number;
  accuracy: number | null;
  /** When the phone saw it (ms since 1970). Missing or odd: now. */
  at?: number | null;
}

export type AutoResult =
  | { ok: true; action: 'started' | 'resumed' | 'returning' | 'ended' | 'discarded' }
  | { ok: false; ignored: 'no-temple' | 'already-open' | 'not-open' | 'old-event' | 'no-devotee' };

interface Dev {
  id: string;
  branch: string;
  lat: number | null;
  lng: number | null;
  radius: number;
}

async function devoteeOfUser(userId: string): Promise<Dev | null> {
  const r = await pool.query(
    `SELECT d.id, d.branch, b.temple_lat AS lat, b.temple_lng AS lng, b.temple_radius_m AS radius
       FROM devotees d JOIN branches b ON b.code = d.branch
      WHERE d.user_id = $1 AND d.active`,
    [userId]
  );
  return (r.rows[0] as Dev | undefined) ?? null;
}

/** Where the temple is for this devotee's branch, and whether automatic visits are on for it. */
export async function geofenceFor(userId: string): Promise<Geofence | null> {
  const d = await devoteeOfUser(userId);
  if (!d) return null;
  return {
    enabled: d.lat != null && d.lng != null,
    branch: d.branch,
    lat: d.lat,
    lng: d.lng,
    radius_m: d.radius,
    min_minutes: MIN_AUTO_MINUTES,
  };
}

/**
 * Close automatic visits left open from an earlier day: out at the end of their own day, no return
 * point, no_return. Cheap, so it runs before any list that would otherwise show "Still in".
 */
export async function closeStaleAuto(devoteeId?: string): Promise<void> {
  // A return that has stood for the dwell time without the phone leaving again: the visit ends when it came back.
  await pool.query(
    `UPDATE devotee_visits
        SET checked_out_at = returning_at, returning_at = NULL
      WHERE auto AND checked_out_at IS NULL AND returning_at IS NOT NULL
        AND returning_at <= NOW() - make_interval(mins => ${RETURN_DWELL_MINUTES})
        AND ($1::uuid IS NULL OR devotee_id = $1::uuid)`,
    [devoteeId ?? null]
  );
  await pool.query(
    `UPDATE devotee_visits
        SET checked_out_at = (date_trunc('day', checked_in_at AT TIME ZONE ${TZ}) + interval '1 day' - interval '1 second') AT TIME ZONE ${TZ},
            no_return = TRUE
      WHERE auto AND checked_out_at IS NULL
        AND checked_in_at < (date_trunc('day', NOW() AT TIME ZONE ${TZ}) AT TIME ZONE ${TZ})
        AND ($1::uuid IS NULL OR devotee_id = $1::uuid)`,
    [devoteeId ?? null]
  );
}

/** The moment the phone saw the event, unless it is missing, in the future, or more than a day old. */
function when(at: unknown): Date {
  const ms = Number(at);
  const now = Date.now();
  if (!Number.isFinite(ms) || ms > now + 60_000 || ms < now - 24 * 3600_000) return new Date(now);
  return new Date(ms);
}

export async function applyAutoEvent(userId: string, ev: AutoEvent): Promise<AutoResult> {
  const dev = await devoteeOfUser(userId);
  if (!dev) return { ok: false, ignored: 'no-devotee' };
  if (dev.lat == null || dev.lng == null) return { ok: false, ignored: 'no-temple' };
  await closeStaleAuto(dev.id);
  const at = when(ev.at);

  if (ev.event === 'exit') {
    // Older than the newest thing already recorded: a retry of something that is over.
    const newest = await pool.query(
      `SELECT GREATEST(MAX(checked_in_at), MAX(checked_out_at)) AS t FROM devotee_visits WHERE devotee_id = $1`,
      [dev.id]
    );
    const t = newest.rows[0]?.t as Date | null | undefined;
    if (t && at.getTime() <= t.getTime()) return { ok: false, ignored: 'old-event' };
    // Back for less than the dwell time and out again: it is the same trip, not a new one.
    const resumed = await pool.query(
      `UPDATE devotee_visits SET returning_at = NULL, out_lat = NULL, out_lng = NULL, out_accuracy = NULL
        WHERE devotee_id = $1 AND auto AND checked_out_at IS NULL AND returning_at IS NOT NULL`,
      [dev.id]
    );
    if (resumed.rowCount) return { ok: true, action: 'resumed' };
    try {
      await pool.query(
        `INSERT INTO devotee_visits (devotee_id, branch, checked_in_at, in_lat, in_lng, in_accuracy, auto)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
        [dev.id, dev.branch, at, ev.lat, ev.lng, ev.accuracy]
      );
      return { ok: true, action: 'started' };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return { ok: false, ignored: 'already-open' };
      throw err;
    }
  }

  const open = await pool.query(
    `SELECT id, checked_in_at FROM devotee_visits WHERE devotee_id = $1 AND auto AND checked_out_at IS NULL`,
    [dev.id]
  );
  const v = open.rows[0] as { id: string; checked_in_at: Date } | undefined;
  if (!v) return { ok: false, ignored: 'not-open' };
  if (at.getTime() < v.checked_in_at.getTime()) return { ok: false, ignored: 'old-event' };
  if (at.getTime() - v.checked_in_at.getTime() < MIN_AUTO_MINUTES * 60_000) {
    await pool.query(`DELETE FROM devotee_visits WHERE id = $1`, [v.id]);
    return { ok: true, action: 'discarded' };
  }
  // Back: held for the dwell time (see closeStaleAuto). A repeat of the same return keeps the first one.
  await pool.query(
    `UPDATE devotee_visits
        SET returning_at = COALESCE(returning_at, $2), out_lat = $3, out_lng = $4, out_accuracy = $5
      WHERE id = $1`,
    [v.id, at, ev.lat, ev.lng, ev.accuracy]
  );
  return { ok: true, action: 'returning' };
}
