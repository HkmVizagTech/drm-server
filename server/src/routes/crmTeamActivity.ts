// Team activity: what each telecaller actually did, day by day. Admin only.
//
// EVERYTHING HERE COMES FROM WHAT DRM ALREADY RECORDS - no new tracking:
//   calls          lead_activities rows of kind 'call' (the one call log: the calling
//                  screen, Nearly gave, the Seva wall, the phone app all write here)
//   talk time      the call's duration_seconds. Only REAL when it came from the phone
//                  app (source other than 'manual'); a duration a caller typed is
//                  reported separately and labelled as logged, never added to the real
//                  figure - the same honesty rule as the Reports page.
//   money          caller_credits (the one immutable record of what a caller raised)
//   links sent     qr_shares
//   follow-ups     leads.next_follow_up_at, counted with the Follow-ups page's own rule
//
// WHAT A NUMBER MEANS, stated plainly because it is used to judge a person's work:
//   Calls made          outbound calls LOGGED that day. A call nobody logs is not here.
//   Answered            calls whose outcome counted as connected (the caller's word, or
//                       the phone's when it came from the app).
//   Active time         the time between a caller's consecutive calls, each gap counted
//                       up to 10 minutes. A longer gap is a break, not work.
//   Idle gaps           gaps between consecutive calls of more than 30 minutes.
//   Overdue / untouched a snapshot of RIGHT NOW (not of the day chosen): follow-up dates
//                       already past, and open assigned leads never called.
//
// Nothing here changes any data.

import { Router } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { FOLLOW_UP_LISTED } from './crmLists';
import { istDate } from '../bootTimezone';
import { sendExport, type ExportFormat } from '../utils/export';

const router = Router();
router.use('/team-activity', authenticate, authorize('admin'));

/* ------------------------------------------------------------- working day */

// There are no targets: callers are only asked to make calls. The one fixed thing is when the
// working day begins, so that "Not started" is not shown at six in the morning.
const WORK_START = '10:00';

/* ---------------------------------------------------------------- scorecard */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (q: unknown): string =>
  typeof q === 'string' && DAY.test(q) && !Number.isNaN(Date.parse(`${q}T00:00:00Z`)) ? q : istDate();

/** The longest window one request may cover, so a careless "All time" cannot scan years of calls. */
const MAX_DAYS = 400;

/**
 * The days a page or file covers, both ends included. `from` and `to` choose a range; the older single
 * `date` still means that one day. A From after the To is turned round, a To in the future is brought back
 * to today, and a window longer than MAX_DAYS keeps its last MAX_DAYS days.
 */
function windowOf(q: Record<string, unknown>): { from: string; to: string } {
  const today = istDate();
  let from = dayOf(q.from ?? q.date);
  let to = dayOf(q.to ?? q.date);
  if (from > to) [from, to] = [to, from];
  if (to > today) to = today;
  if (from > to) from = to;
  if (shift(from, MAX_DAYS) < to) from = shift(to, -MAX_DAYS);
  return { from, to };
}

/** A calendar date shifted by whole days, as YYYY-MM-DD (pure date arithmetic, no time zones involved). */
function shift(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// $1 is the first day and $2 the last day, both included.
const IN_DAY = `a.occurred_at >= $1::date AND a.occurred_at < $2::date + 1`;
// Every talk counts: calls the caller made and calls a donor made to them that
// were picked up. A missed call is nobody's work, so it is left out.
const OUTBOUND_CALL = `a.kind = 'call' AND COALESCE(a.direction, 'outbound') IN ('outbound', 'inbound') AND a.user_id IS NOT NULL`;

export interface Scorecard {
  id: string;
  name: string;
  role: string;
  last_login_at: string | null;
  calls: number;
  connected: number;
  unanswered: number;
  answered_pct: number | null;
  talk_real_seconds: number;
  talk_logged_seconds: number;
  first_call_at: string | null;
  last_call_at: string | null;
  active_minutes: number;
  idle_gaps: number;
  longest_gap_minutes: number;
  seva_wall_calls: number;
  patron_calls: number;
  inbound_calls: number;
  donors_reached: number;
  overdue_followups: number;
  due_today_followups: number;
  untouched_leads: number;
  raised: number;
  /** Of `raised`, the part somebody has checked against a statement, and the part still on the caller's word. */
  raised_verified: number;
  raised_awaiting: number;
  credits: number;
  links_sent: number;
  /** Days in the window on which this caller logged at least one call. */
  active_days: number;
  trend_7d: number[];
  status: 'live' | 'idle' | 'not_started' | 'before_hours' | null;
  minutes_since_last_call: number | null;
}

async function scorecards(from: string, to: string): Promise<{ rows: Scorecard[] }> {
  // "Calling now / not started" only make sense for the one day that is still going on.
  const isToday = from === to && to === istDate();

  const [people, stats, follow, untouched, credits, links, trend, clock] = await Promise.all([
    pool.query(
      `SELECT u.id, u.name, u.role, u.last_login_at
         FROM users u
        WHERE u.role <> 'devotee'
          AND ((u.role = 'caller' AND u.active)
           OR u.id IN (SELECT a.user_id FROM lead_activities a WHERE ${OUTBOUND_CALL} AND ${IN_DAY})
           OR u.id IN (SELECT c.user_id FROM caller_credits c
                        WHERE c.status = 'active' AND c.occurred_at >= $1::date AND c.occurred_at < $2::date + 1))
        ORDER BY u.name`,
      [from, to]
    ),
    pool.query(
      `WITH c AS (
         SELECT a.user_id, a.occurred_at, a.connected, a.duration_seconds, a.source, a.disposition, a.lead_id, a.direction,
                -- Gaps are measured inside one working day: the night between two days is not a break.
                a.occurred_at - lag(a.occurred_at) OVER (
                  PARTITION BY a.user_id, (a.occurred_at AT TIME ZONE 'Asia/Kolkata')::date ORDER BY a.occurred_at) AS gap,
                (a.occurred_at AT TIME ZONE 'Asia/Kolkata')::date AS call_day,
                -- A call to somebody who asked to become a patron: they carry the 'patron' tag.
                EXISTS (SELECT 1 FROM leads pl WHERE pl.id = a.lead_id AND 'patron' = ANY(pl.tags)) AS is_patron
           FROM lead_activities a
          WHERE ${OUTBOUND_CALL} AND ${IN_DAY}
       )
       SELECT user_id,
              COUNT(*)::int                                                              AS calls,
              COUNT(*) FILTER (WHERE connected IS TRUE)::int                             AS connected,
              COUNT(*) FILTER (WHERE direction = 'inbound')::int                         AS inbound_calls,
              COALESCE(SUM(duration_seconds) FILTER (WHERE source <> 'manual'), 0)::int  AS talk_real_seconds,
              COALESCE(SUM(duration_seconds) FILTER (WHERE source = 'manual'), 0)::int   AS talk_logged_seconds,
              MIN(occurred_at)                                                           AS first_call_at,
              MAX(occurred_at)                                                           AS last_call_at,
              COALESCE(SUM(LEAST(EXTRACT(EPOCH FROM gap), 600)) FILTER (WHERE gap IS NOT NULL), 0)::int AS active_seconds,
              COUNT(*) FILTER (WHERE gap > INTERVAL '30 minutes')::int                   AS idle_gaps,
              COALESCE(MAX(EXTRACT(EPOCH FROM gap)), 0)::int                             AS longest_gap_seconds,
              COUNT(*) FILTER (WHERE disposition LIKE 'seva_wall%')::int                 AS seva_wall_calls,
              COUNT(*) FILTER (WHERE is_patron)::int                                     AS patron_calls,
              COUNT(DISTINCT lead_id) FILTER (WHERE connected IS TRUE)::int              AS donors_reached,
              COUNT(DISTINCT call_day)::int                                              AS active_days
         FROM c GROUP BY user_id`,
      [from, to]
    ),
    pool.query(
      `SELECT l.assigned_to AS user_id,
              COUNT(*) FILTER (WHERE l.next_follow_up_at <  $1::date)::int AS overdue,
              COUNT(*) FILTER (WHERE l.next_follow_up_at >= $1::date AND l.next_follow_up_at < $1::date + 1)::int AS due_today
         FROM leads l JOIN crm_statuses s ON s.slug = l.status AND s.is_open
        WHERE l.assigned_to IS NOT NULL AND l.next_follow_up_at IS NOT NULL AND NOT l.do_not_call
          AND ${FOLLOW_UP_LISTED}
        GROUP BY 1`,
      [to]
    ),
    pool.query(
      `SELECT l.assigned_to AS user_id, COUNT(*)::int AS n
         FROM leads l JOIN crm_statuses s ON s.slug = l.status AND s.is_open
        WHERE l.assigned_to IS NOT NULL AND l.call_attempts = 0 AND NOT l.do_not_call
        GROUP BY 1`
    ),
    pool.query(
      `SELECT c.user_id,
              COALESCE(SUM(c.amount), 0)::float8 AS raised,
              COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NOT NULL), 0)::float8 AS verified,
              COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NULL), 0)::float8 AS awaiting,
              COUNT(*)::int AS n
         FROM caller_credits c
        WHERE c.status = 'active' AND c.occurred_at >= $1::date AND c.occurred_at < $2::date + 1
        GROUP BY 1`,
      [from, to]
    ),
    pool.query(
      `SELECT shared_by AS user_id, COUNT(*)::int AS n FROM qr_shares
        WHERE shared_by IS NOT NULL AND created_at >= $1::date AND created_at < $2::date + 1 GROUP BY 1`,
      [from, to]
    ),
    pool.query(
      `SELECT a.user_id, (a.occurred_at AT TIME ZONE 'Asia/Kolkata')::date AS d, COUNT(*)::int AS n
         FROM lead_activities a
        WHERE ${OUTBOUND_CALL} AND a.occurred_at >= $1::date - 6 AND a.occurred_at < $1::date + 1
        GROUP BY 1, 2`,
      [to]
    ),
    pool.query(`SELECT to_char(NOW() AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS hhmm`),
  ]);

  const by = <T extends { user_id: string }>(r: { rows: T[] }) => new Map(r.rows.map((x) => [x.user_id, x]));
  const S = by(stats as { rows: any[] }), F = by(follow as { rows: any[] }), U = by(untouched as { rows: any[] });
  const C = by(credits as { rows: any[] }), L = by(links as { rows: any[] });
  const days = Array.from({ length: 7 }, (_, i) => shift(to, i - 6));
  const T = new Map<string, Map<string, number>>();
  for (const r of trend.rows) {
    if (!T.has(r.user_id)) T.set(r.user_id, new Map());
    T.get(r.user_id)!.set(r.d, r.n);
  }
  const nowHHMM = clock.rows[0].hhmm as string;

  const rows: Scorecard[] = people.rows.map((p) => {
    const s = S.get(p.id) ?? {};
    const f = F.get(p.id) ?? {};
    const calls = s.calls ?? 0;
    const connected = s.connected ?? 0;
    const last = s.last_call_at ? new Date(s.last_call_at) : null;
    const since = last ? Math.round((Date.now() - last.getTime()) / 60000) : null;
    let status: Scorecard['status'] = null;
    if (isToday) {
      if (calls > 0) status = since !== null && since <= 15 ? 'live' : 'idle';
      else status = nowHHMM >= WORK_START ? 'not_started' : 'before_hours';
    }
    return {
      id: p.id,
      name: p.name,
      role: p.role,
      last_login_at: p.last_login_at,
      calls,
      connected,
      unanswered: calls - connected,
      answered_pct: calls ? Math.round((connected / calls) * 100) : null,
      talk_real_seconds: s.talk_real_seconds ?? 0,
      talk_logged_seconds: s.talk_logged_seconds ?? 0,
      first_call_at: s.first_call_at ?? null,
      last_call_at: s.last_call_at ?? null,
      active_minutes: Math.round((s.active_seconds ?? 0) / 60),
      idle_gaps: s.idle_gaps ?? 0,
      longest_gap_minutes: Math.round((s.longest_gap_seconds ?? 0) / 60),
      seva_wall_calls: s.seva_wall_calls ?? 0,
      patron_calls: s.patron_calls ?? 0,
      inbound_calls: s.inbound_calls ?? 0,
      donors_reached: s.donors_reached ?? 0,
      overdue_followups: f.overdue ?? 0,
      due_today_followups: f.due_today ?? 0,
      untouched_leads: U.get(p.id)?.n ?? 0,
      raised: C.get(p.id)?.raised ?? 0,
      raised_verified: C.get(p.id)?.verified ?? 0,
      raised_awaiting: C.get(p.id)?.awaiting ?? 0,
      credits: C.get(p.id)?.n ?? 0,
      links_sent: L.get(p.id)?.n ?? 0,
      active_days: s.active_days ?? 0,
      trend_7d: days.map((d) => T.get(p.id)?.get(d) ?? 0),
      status,
      minutes_since_last_call: isToday ? since : null,
    };
  });
  return { rows };
}

router.get('/team-activity', async (req, res) => {
  const { from, to } = windowOf(req.query as Record<string, unknown>);
  try {
    const { rows } = await scorecards(from, to);
    const sum = (f: (r: Scorecard) => number) => rows.reduce((n, r) => n + f(r), 0);
    res.json({
      date: to,
      from,
      to,
      single: from === to,
      today: from === to && to === istDate(),
      callers: rows,
      totals: {
        callers: rows.length,
        working_now: rows.filter((r) => r.status === 'live').length,
        not_started: rows.filter((r) => r.status === 'not_started').length,
        calls: sum((r) => r.calls),
        connected: sum((r) => r.connected),
        talk_real_seconds: sum((r) => r.talk_real_seconds),
        talk_logged_seconds: sum((r) => r.talk_logged_seconds),
        raised: sum((r) => r.raised),
        raised_verified: sum((r) => r.raised_verified),
        raised_awaiting: sum((r) => r.raised_awaiting),
        overdue_followups: sum((r) => r.overdue_followups),
        untouched_leads: sum((r) => r.untouched_leads),
      },
    });
  } catch (err) {
    console.error('team-activity error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the team activity.' });
  }
});

/* ------------------------------------------------------------------- export */

async function exportDay(req: import('express').Request, res: import('express').Response, format: ExportFormat) {
  const { from, to } = windowOf(req.query as Record<string, unknown>);
  try {
    const { rows } = await scorecards(from, to);
    await sendExport(res, format, {
      name: 'team-activity',
      rows,
      filterSummary: `Team activity for ${from === to ? from : `${from} to ${to}`}. Follow-ups overdue and untouched leads are as of the moment of download.`,
      columns: [
        { header: 'Caller', value: (r) => r.name },
        { header: 'Days worked', value: (r) => r.active_days, kind: 'number' },
        { header: 'Calls made', value: (r) => r.calls, kind: 'number' },
        { header: 'Answered', value: (r) => r.connected, kind: 'number' },
        { header: 'Answered %', value: (r) => r.answered_pct ?? '', kind: 'number' },
        { header: 'Talk time, measured (seconds)', value: (r) => r.talk_real_seconds, kind: 'number' },
        { header: 'Talk time, typed by the caller (seconds)', value: (r) => r.talk_logged_seconds, kind: 'number' },
        { header: 'First call', value: (r) => r.first_call_at, kind: 'datetime' },
        { header: 'Last call', value: (r) => r.last_call_at, kind: 'datetime' },
        { header: 'Active time (min)', value: (r) => r.active_minutes, kind: 'number' },
        { header: 'Breaks over 30 min', value: (r) => r.idle_gaps, kind: 'number' },
        { header: 'Longest gap (min)', value: (r) => r.longest_gap_minutes, kind: 'number' },
        { header: 'Calls from donors', value: (r) => r.inbound_calls, kind: 'number' },
        { header: 'Donors reached', value: (r) => r.donors_reached, kind: 'number' },
        { header: 'Seva wall calls', value: (r) => r.seva_wall_calls, kind: 'number' },
        { header: 'Patron calls', value: (r) => r.patron_calls, kind: 'number' },
        { header: 'Follow-ups overdue (now)', value: (r) => r.overdue_followups, kind: 'number' },
        { header: 'Untouched leads (now)', value: (r) => r.untouched_leads, kind: 'number' },
        { header: 'Money credited', value: (r) => r.raised, kind: 'money' },
        { header: 'Credited, verified', value: (r) => r.raised_verified, kind: 'money' },
        { header: 'Credited, awaiting verification', value: (r) => r.raised_awaiting, kind: 'money' },
        { header: 'Credits (count)', value: (r) => r.credits, kind: 'number' },
        { header: 'Links sent', value: (r) => r.links_sent, kind: 'number' },
      ],
    });
  } catch (err) {
    console.error('team-activity export error:', (err as Error).message);
    res.status(500).json({ error: 'Could not download. Try again.' });
  }
}
// Everything each caller has raised, all time (not limited to the page's dates): the credited money, how much of it
// has been checked, and when they first and last raised something. Before '/:userId' so "lifetime" is not read as a user.
router.get('/team-activity/lifetime', async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT c.user_id, u.name, u.role, u.active,
              COALESCE(SUM(c.amount), 0)::float8 AS raised,
              COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NOT NULL), 0)::float8 AS verified,
              COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NULL), 0)::float8 AS awaiting,
              COUNT(*)::int AS credits,
              to_char(MIN(c.occurred_at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS first_on,
              to_char(MAX(c.occurred_at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS last_on
         FROM caller_credits c JOIN users u ON u.id = c.user_id
        WHERE c.status = 'active'
        GROUP BY c.user_id, u.name, u.role, u.active
        ORDER BY raised DESC, u.name`
    );
    const rows = r.rows as { raised: number; verified: number; awaiting: number; credits: number }[];
    res.json({
      callers: rows,
      totals: {
        raised: rows.reduce((a, x) => a + x.raised, 0),
        verified: rows.reduce((a, x) => a + x.verified, 0),
        awaiting: rows.reduce((a, x) => a + x.awaiting, 0),
        credits: rows.reduce((a, x) => a + x.credits, 0),
      },
    });
  } catch (e) {
    console.error('team-activity lifetime error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the totals.' });
  }
});

// What each caller raised in one calendar month (IST): ?month=YYYY-MM, default this month. Before '/:userId'.
router.get('/team-activity/monthly', async (req, res) => {
  try {
    const q = String(req.query.month ?? '');
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : istDate().slice(0, 7);
    const r = await pool.query(
      `SELECT c.user_id, u.name, u.active,
              COALESCE(SUM(c.amount), 0)::float8 AS raised,
              COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NOT NULL), 0)::float8 AS verified,
              COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NULL), 0)::float8 AS awaiting,
              COUNT(*)::int AS credits,
              COUNT(DISTINCT to_char(c.occurred_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'))::int AS days_with_credits
         FROM caller_credits c JOIN users u ON u.id = c.user_id
        WHERE c.status = 'active'
          AND to_char(c.occurred_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') = $1
        GROUP BY c.user_id, u.name, u.active
        ORDER BY raised DESC, u.name`,
      [month]
    );
    const rows = r.rows as { raised: number; verified: number; awaiting: number; credits: number }[];
    res.json({
      month,
      callers: rows,
      totals: {
        raised: rows.reduce((a, x) => a + x.raised, 0),
        verified: rows.reduce((a, x) => a + x.verified, 0),
        awaiting: rows.reduce((a, x) => a + x.awaiting, 0),
        credits: rows.reduce((a, x) => a + x.credits, 0),
      },
    });
  } catch (e) {
    console.error('team-activity monthly error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the monthly report.' });
  }
});

router.get('/team-activity/export.csv', (req, res) => exportDay(req, res, 'csv'));
router.get('/team-activity/export.xlsx', (req, res) => exportDay(req, res, 'xlsx'));

/* ---------------------------------------------------------------- drill-down */

// One caller's day: every call in order, the hours they worked, how their calls ended, how
// the last two weeks went, and their calling sessions.
router.get('/team-activity/:userId', async (req, res) => {
  const id = String(req.params.userId);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'Caller not found.' });
  const { from, to } = windowOf(req.query as Record<string, unknown>);
  try {
    const who = await pool.query(`SELECT id, name, role, last_login_at FROM users WHERE id = $1`, [id]);
    if (!who.rowCount) return res.status(404).json({ error: 'Caller not found.' });

    // $1 first day, $2 last day, $3 the caller.
    const mine = `a.user_id = $3 AND a.kind = 'call' AND ${IN_DAY}`;
    const [timeline, hourly, outcomes, daily, sessions, credits, moneyByDay, moneyByKind] = await Promise.all([
      pool.query(
        `SELECT a.id, a.occurred_at, a.direction, a.disposition, d.label AS outcome, a.connected, a.duration_seconds,
                a.source, a.note, a.recording_url, l.id AS lead_id, l.name AS donor_name, l.phone
           FROM lead_activities a
           LEFT JOIN crm_dispositions d ON d.slug = a.disposition
           LEFT JOIN leads l ON l.id = a.lead_id
          WHERE ${mine}
          ORDER BY a.occurred_at DESC LIMIT 1000`,
        [from, to, id]
      ),
      pool.query(
        `SELECT EXTRACT(HOUR FROM a.occurred_at AT TIME ZONE 'Asia/Kolkata')::int AS hour,
                COUNT(*)::int AS calls, COUNT(*) FILTER (WHERE a.connected IS TRUE)::int AS connected
           FROM lead_activities a WHERE ${mine} GROUP BY 1 ORDER BY 1`,
        [from, to, id]
      ),
      pool.query(
        `SELECT COALESCE(d.label, a.disposition, 'Unknown') AS outcome, COUNT(*)::int AS n
           FROM lead_activities a LEFT JOIN crm_dispositions d ON d.slug = a.disposition
          WHERE ${mine} GROUP BY 1 ORDER BY 2 DESC`,
        [from, to, id]
      ),
      pool.query(
        `SELECT (a.occurred_at AT TIME ZONE 'Asia/Kolkata')::date AS d, COUNT(*)::int AS calls,
                COUNT(*) FILTER (WHERE a.connected IS TRUE)::int AS connected
           FROM lead_activities a
          WHERE ${mine}
          GROUP BY 1 ORDER BY 1`,
        [from, to, id]
      ),
      pool.query(
        `SELECT s.id, s.started_at, s.ended_at, s.last_active_at, s.calls_logged, s.connected
           FROM calling_sessions s
          WHERE s.user_id = $3 AND s.started_at >= $1::date AND s.started_at < $2::date + 1
          ORDER BY s.started_at DESC LIMIT 200`,
        [from, to, id]
      ),
      // Every credit this caller earned in the window: what was raised, how, and whether anybody has
      // checked it. The donor is the person on the credit, or the lead it came from.
      pool.query(
        `SELECT c.id, c.occurred_at, c.amount::float8 AS amount, c.kind, c.note, c.verified_at,
                COALESCE(p.name, l.name) AS donor_name, COALESCE(p.phone, l.phone) AS phone
           FROM caller_credits c
           LEFT JOIN people p ON p.id = c.person_id
           LEFT JOIN leads  l ON l.id = c.lead_id
          WHERE c.user_id = $3 AND c.status = 'active' AND c.occurred_at >= $1::date AND c.occurred_at < $2::date + 1
          ORDER BY c.occurred_at DESC LIMIT 1000`,
        [from, to, id]
      ),
      pool.query(
        `SELECT (c.occurred_at AT TIME ZONE 'Asia/Kolkata')::date AS d, SUM(c.amount)::float8 AS raised, COUNT(*)::int AS n
           FROM caller_credits c
          WHERE c.user_id = $3 AND c.status = 'active' AND c.occurred_at >= $1::date AND c.occurred_at < $2::date + 1
          GROUP BY 1`,
        [from, to, id]
      ),
      // Totals come from the database, not from the (capped) list above.
      pool.query(
        `SELECT c.kind, SUM(c.amount)::float8 AS raised, COUNT(*)::int AS n,
                COALESCE(SUM(c.amount) FILTER (WHERE c.verified_at IS NOT NULL), 0)::float8 AS verified
           FROM caller_credits c
          WHERE c.user_id = $3 AND c.status = 'active' AND c.occurred_at >= $1::date AND c.occurred_at < $2::date + 1
          GROUP BY 1 ORDER BY 2 DESC`,
        [from, to, id]
      ),
    ]);

    // One row per day, so a quiet day shows as a gap rather than being skipped. A very long window shows
    // its most recent 92 days; the totals above are always for the whole window.
    const shown = shift(to, -91) > from ? shift(to, -91) : from;
    const dayList: string[] = [];
    for (let d = shown; d <= to; d = shift(d, 1)) dayList.push(d);
    const key = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
    const callsBy = new Map(daily.rows.map((r) => [key(r.d), r]));
    const moneyBy = new Map(moneyByDay.rows.map((r) => [key(r.d), r]));
    const raised = moneyByKind.rows.reduce((n, r) => n + r.raised, 0);
    const verified = moneyByKind.rows.reduce((n, r) => n + r.verified, 0);
    res.json({
      caller: who.rows[0],
      date: to,
      from,
      to,
      single: from === to,
      timeline: timeline.rows,
      timeline_capped: timeline.rows.length >= 1000,
      hourly: hourly.rows,
      outcomes: outcomes.rows,
      days: dayList.map((d) => ({
        date: d,
        calls: callsBy.get(d)?.calls ?? 0,
        connected: callsBy.get(d)?.connected ?? 0,
        raised: moneyBy.get(d)?.raised ?? 0,
      })),
      sessions: sessions.rows,
      money: {
        raised,
        verified,
        awaiting: raised - verified,
        credits: moneyByKind.rows.reduce((n, r) => n + r.n, 0),
        by_kind: moneyByKind.rows,
        list: credits.rows,
        list_capped: credits.rows.length >= 1000,
      },
    });
  } catch (err) {
    console.error('team-activity drill-down error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load that caller.' });
  }
});

export default router;
