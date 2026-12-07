// Caller monitor: are the callers really on the phone? Admin only.
//
// WHY THIS IS NOT TEAM ACTIVITY
// Team activity counts calls the caller LOGGED in DRM. A logged call can be typed by hand with nothing behind it,
// and a real call can be made and never logged. This screen starts from the PHONE: the call log the DRM phone app
// reads off each caller's phone (phone_calls), and sets it beside what was logged and what was recorded.
//
// WHAT IT CHECKS, per caller, for a day or a range
//   On the phone      calls dialled and received, calls that were really talked (30 seconds or more), talk time,
//                     calls under 10 seconds (ringing through the list), first and last call, breaks over 30 minutes
//   Logged vs phone   calls logged by hand with no phone call behind them; calls logged as "connected" while the
//                     phone shows under 10 seconds; calls dialled but never logged
//   Recordings        of the talked calls, how many recordings arrived, and how many an admin has listened to
//   The phone         when it last synced with DRM - a caller whose phone is silent cannot be checked
// and a list of ALERTS written in plain words, and a short list of recordings to listen to first.
//
// Nothing here changes any data. Playing a recording goes through the existing recordings screen, which already
// writes who listened (recording_listens).

import { Router } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { istDate } from '../bootTimezone';

const router = Router();
router.use(authenticate, authorize('admin'));

/** A call this long was a real conversation. */
export const TALKED_SECONDS = 30;
/** A call this short was dialled and dropped. */
export const SHORT_SECONDS = 10;
const WORK_START = '10:00';
const WORK_END = '19:00';
/** Today: no call for this long during working hours is worth an alert. */
const IDLE_ALERT_MINUTES = 45;
/** Today: a phone that has not synced for this long during working hours. */
const SYNC_ALERT_HOURS = 3;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (q: unknown): string => (typeof q === 'string' && DAY.test(q) && !Number.isNaN(Date.parse(`${q}T00:00:00Z`)) ? q : istDate());
function shift(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function windowOf(q: Record<string, unknown>): { from: string; to: string } {
  const today = istDate();
  let from = dayOf(q.from ?? q.date);
  let to = dayOf(q.to ?? q.date);
  if (from > to) [from, to] = [to, from];
  if (to > today) to = today;
  if (from > to) from = to;
  if (shift(from, 92) < to) from = shift(to, -92);
  return { from, to };
}

const PC_IN = `pc.started_at >= $1::date AND pc.started_at < $2::date + 1 AND pc.user_id IS NOT NULL`;
const ACT_IN = `a.occurred_at >= $1::date AND a.occurred_at < $2::date + 1 AND a.kind = 'call' AND a.user_id IS NOT NULL`;

export interface Alert { user_id: string; name: string; severity: 'high' | 'warn'; text: string }

export interface Monitor {
  id: string;
  name: string;
  status: 'live' | 'idle' | 'not_started' | 'before_hours' | null;
  minutes_since_last_call: number | null;
  // on the phone
  calls: number;
  dialled: number;
  received: number;
  talked: number;
  talk_seconds: number;
  short_calls: number;
  first_call_at: string | null;
  last_call_at: string | null;
  idle_gaps: number;
  longest_gap_minutes: number;
  // logged in DRM vs the phone
  logged: number;
  logged_by_hand: number;
  claimed_connected_short: number;
  dialled_not_logged: number;
  // recordings of the talked calls
  rec_uploaded: number;
  rec_missing: number;
  rec_listened: number;
  // the phone
  devices: number;
  last_sync_at: string | null;
  hours_since_sync: number | null;
}

export async function monitor(from: string, to: string): Promise<{ callers: Monitor[]; alerts: Alert[]; review: ReviewRow[] }> {
  const isToday = from === to && to === istDate();
  const [people, phone, logged, recs, devs, clock] = await Promise.all([
    pool.query(
      `SELECT u.id, u.name FROM users u
        WHERE u.role <> 'devotee'
          AND ((u.role = 'caller' AND u.active)
               OR u.id IN (SELECT pc.user_id FROM phone_calls pc WHERE ${PC_IN}))
        ORDER BY u.name`,
      [from, to]
    ),
    pool.query(
      `WITH c AS (
         SELECT pc.user_id, pc.direction, pc.duration_seconds, pc.started_at, pc.activity_id,
                pc.started_at - lag(pc.started_at) OVER (
                  PARTITION BY pc.user_id, (pc.started_at AT TIME ZONE 'Asia/Kolkata')::date ORDER BY pc.started_at) AS gap
           FROM phone_calls pc WHERE ${PC_IN} AND pc.direction <> 'missed')
       SELECT user_id,
              COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE direction = 'outbound')::int AS dialled,
              COUNT(*) FILTER (WHERE direction = 'inbound')::int AS received,
              COUNT(*) FILTER (WHERE duration_seconds >= ${TALKED_SECONDS})::int AS talked,
              COALESCE(SUM(duration_seconds) FILTER (WHERE duration_seconds >= ${TALKED_SECONDS}), 0)::int AS talk_seconds,
              COUNT(*) FILTER (WHERE direction = 'outbound' AND duration_seconds < ${SHORT_SECONDS})::int AS short_calls,
              MIN(started_at) AS first_call_at, MAX(started_at) AS last_call_at,
              COUNT(*) FILTER (WHERE gap > INTERVAL '30 minutes')::int AS idle_gaps,
              COALESCE(MAX(EXTRACT(EPOCH FROM gap)), 0)::int AS longest_gap_seconds,
              COUNT(*) FILTER (WHERE direction = 'outbound' AND activity_id IS NULL)::int AS dialled_not_logged
         FROM c GROUP BY user_id`,
      [from, to]
    ),
    pool.query(
      `SELECT a.user_id,
              COUNT(*)::int AS logged,
              -- typed in by hand: no phone call is linked to it
              COUNT(*) FILTER (WHERE a.source = 'manual' AND NOT EXISTS (SELECT 1 FROM phone_calls pc WHERE pc.activity_id = a.id))::int AS logged_by_hand,
              -- marked "connected" but the phone shows the call lasted a few seconds
              COUNT(*) FILTER (WHERE a.connected IS TRUE AND EXISTS (
                 SELECT 1 FROM phone_calls pc WHERE pc.activity_id = a.id AND pc.duration_seconds < ${SHORT_SECONDS}))::int AS claimed_connected_short
         FROM lead_activities a WHERE ${ACT_IN} AND COALESCE(a.direction, 'outbound') IN ('outbound', 'inbound')
        GROUP BY a.user_id`,
      [from, to]
    ),
    pool.query(
      `SELECT pc.user_id,
              COUNT(*) FILTER (WHERE pc.recording_status = 'uploaded')::int AS uploaded,
              -- not here and not coming: still waiting or looked for and not found, after two hours
              COUNT(*) FILTER (WHERE pc.recording_status IN ('waiting', 'none') AND pc.started_at < now() - INTERVAL '2 hours')::int AS missing,
              COUNT(*) FILTER (WHERE pc.recording_status = 'uploaded' AND EXISTS (SELECT 1 FROM recording_listens rl WHERE rl.call_id = pc.id))::int AS listened
         FROM phone_calls pc
        WHERE ${PC_IN} AND pc.duration_seconds >= ${TALKED_SECONDS} AND pc.recording_status <> 'not_needed'
        GROUP BY pc.user_id`,
      [from, to]
    ),
    pool.query(`SELECT user_id, COUNT(*)::int AS devices, MAX(last_sync_at) AS last_sync_at FROM app_devices GROUP BY user_id`),
    pool.query(`SELECT to_char(NOW() AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS hhmm`),
  ]);

  const by = (r: { rows: any[] }) => new Map<string, any>(r.rows.map((x) => [x.user_id, x]));
  const P = by(phone), L = by(logged), R = by(recs), D = by(devs);
  const nowHHMM = clock.rows[0].hhmm as string;
  const working = nowHHMM >= WORK_START && nowHHMM < WORK_END;

  const callers: Monitor[] = people.rows.map((u) => {
    const p = P.get(u.id) ?? {}, l = L.get(u.id) ?? {}, r = R.get(u.id) ?? {}, d = D.get(u.id) ?? {};
    const calls = p.calls ?? 0;
    const last = p.last_call_at ? new Date(p.last_call_at) : null;
    const since = last ? Math.round((Date.now() - last.getTime()) / 60000) : null;
    let status: Monitor['status'] = null;
    if (isToday) status = calls > 0 ? (since !== null && since <= 15 ? 'live' : 'idle') : nowHHMM >= WORK_START ? 'not_started' : 'before_hours';
    const sync = d.last_sync_at ? new Date(d.last_sync_at) : null;
    return {
      id: u.id, name: u.name, status, minutes_since_last_call: isToday ? since : null,
      calls, dialled: p.dialled ?? 0, received: p.received ?? 0, talked: p.talked ?? 0, talk_seconds: p.talk_seconds ?? 0,
      short_calls: p.short_calls ?? 0, first_call_at: p.first_call_at ?? null, last_call_at: p.last_call_at ?? null,
      idle_gaps: p.idle_gaps ?? 0, longest_gap_minutes: Math.round((p.longest_gap_seconds ?? 0) / 60),
      logged: l.logged ?? 0, logged_by_hand: l.logged_by_hand ?? 0, claimed_connected_short: l.claimed_connected_short ?? 0,
      dialled_not_logged: p.dialled_not_logged ?? 0,
      rec_uploaded: r.uploaded ?? 0, rec_missing: r.missing ?? 0, rec_listened: r.listened ?? 0,
      devices: d.devices ?? 0, last_sync_at: d.last_sync_at ?? null,
      hours_since_sync: sync ? Math.round(((Date.now() - sync.getTime()) / 3600000) * 10) / 10 : null,
    };
  });

  // ---- alerts, in plain words
  const alerts: Alert[] = [];
  const add = (c: Monitor, severity: Alert['severity'], text: string) => alerts.push({ user_id: c.id, name: c.name, severity, text });
  for (const c of callers) {
    if (isToday && c.status === 'not_started') add(c, 'high', `has not made a single call today (it is past ${WORK_START}).`);
    if (isToday && c.status === 'idle' && working && (c.minutes_since_last_call ?? 0) >= IDLE_ALERT_MINUTES) add(c, 'warn', `last call was ${c.minutes_since_last_call} minutes ago.`);
    if (c.dialled >= 10 && c.short_calls / c.dialled >= 0.4) add(c, 'warn', `${c.short_calls} of ${c.dialled} calls lasted under ${SHORT_SECONDS} seconds - the list may be rung through without talking.`);
    if (c.logged_by_hand >= 3) add(c, 'high', `logged ${c.logged_by_hand} calls by hand with no phone call behind them.`);
    if (c.claimed_connected_short >= 2) add(c, 'high', `marked ${c.claimed_connected_short} calls as answered, but the phone shows them lasting under ${SHORT_SECONDS} seconds.`);
    if (c.dialled_not_logged >= 10) add(c, 'warn', `${c.dialled_not_logged} calls were dialled but never logged in DRM.`);
    const recsDue = c.rec_uploaded + c.rec_missing;
    if (recsDue >= 5 && c.rec_missing / recsDue >= 0.3) add(c, 'warn', `${c.rec_missing} of ${recsDue} conversations have no recording - check the phone's recording setting.`);
    if (c.devices === 0 && c.logged > 0) add(c, 'warn', 'has logged calls but no phone is linked to DRM, so nothing can be checked.');
    else if (isToday && working && c.devices > 0 && (c.hours_since_sync === null || c.hours_since_sync >= SYNC_ALERT_HOURS)) add(c, 'warn', c.hours_since_sync === null ? 'phone has never synced with DRM.' : `phone has not synced with DRM for ${c.hours_since_sync} hours.`);
  }
  alerts.sort((a, b) => (a.severity === b.severity ? a.name.localeCompare(b.name) : a.severity === 'high' ? -1 : 1));

  return { callers, alerts, review: await reviewList(from, to) };
}

export interface ReviewRow { call_id: string; caller: string; donor: string | null; phone: string; started_at: string; duration_seconds: number; why: string }

/** Recordings to listen to first: the suspicious ones, then the newest nobody has heard. */
async function reviewList(from: string, to: string): Promise<ReviewRow[]> {
  return (await pool.query(
    `SELECT pc.id AS call_id, u.name AS caller, l.name AS donor, pc.phone, pc.started_at, pc.duration_seconds,
            CASE WHEN EXISTS (SELECT 1 FROM lead_activities a WHERE a.id = pc.activity_id AND a.connected IS TRUE AND pc.duration_seconds < 60)
                 THEN 'Marked answered, but short' ELSE 'Not listened to yet' END AS why
       FROM phone_calls pc
       JOIN users u ON u.id = pc.user_id
       LEFT JOIN leads l ON l.id = pc.lead_id
      WHERE ${PC_IN} AND pc.recording_status = 'uploaded' AND pc.duration_seconds >= ${TALKED_SECONDS}
        AND NOT EXISTS (SELECT 1 FROM recording_listens rl WHERE rl.call_id = pc.id)
      ORDER BY (EXISTS (SELECT 1 FROM lead_activities a WHERE a.id = pc.activity_id AND a.connected IS TRUE AND pc.duration_seconds < 60)) DESC, pc.started_at DESC
      LIMIT 15`,
    [from, to]
  )).rows;
}

router.get('/', async (req, res) => {
  const { from, to } = windowOf(req.query as Record<string, unknown>);
  try {
    const m = await monitor(from, to);
    res.json({ from, to, today: from === to && to === istDate(), ...m, talked_seconds: TALKED_SECONDS, short_seconds: SHORT_SECONDS });
  } catch (err) {
    console.error('caller-monitor error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the caller monitor.' });
  }
});

export default router;
