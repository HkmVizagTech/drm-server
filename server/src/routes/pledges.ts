// Pledge tracker: what donors promised on a call ("I will give 5,000 next week"), and whether they did.
//
//   GET /api/pledges?days=90&mine=true   every promise made in the last N days with its state, and totals
//
// A pledge is a reminder a caller saved with a call (lead_reminders: the date, the amount, the occasion). Nothing new
// is typed: the Promise box on the call screen and in Donor care already saves it. This page only adds the
// answer the reminder board does not give - did the donor give?
//
// How a promise is checked
//   - Gifts from the donor (matched by phone, site and website gifts alike) AFTER the promise was made count.
//   - A gift counts for the newest promise made before it, so two promises are not both credited with one gift.
//   - Kept     = given what was promised (or anything, when no amount was said).
//   - Part     = given something, less than promised.
//   - Overdue  = the date has passed and nothing has come.
//   - Due today / Coming = the date is today / later.
//   - A promise the caller dismissed is left out.
// Callers see their own promises; admins see everyone's.

import { Router } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { istDate } from '../bootTimezone';

const router = Router();
router.use(authenticate, authorize('admin', 'caller'));

export type PledgeState = 'kept' | 'part' | 'overdue' | 'today' | 'coming';

export interface PledgeRow {
  id: string;
  lead_id: string;
  name: string;
  phone: string;
  title: string;
  occasion: string | null;
  promised: number | null;
  due_at: string;
  due_day: string;
  made_at: string;
  made_by: string | null;
  owner: string | null;
  owner_id: string | null;
  gifts: number;
  received: number;
  first_gift_at: string | null;
  state: PledgeState;
  /** Still to come for a part-paid promise; null when no amount was said. */
  short_by: number | null;
  do_not_call: boolean;
}

export interface PledgeBoard {
  days: number;
  today: string;
  totals: {
    count: number;
    promised: number;
    received: number;
    by_state: Record<PledgeState, number>;
    overdue_amount: number;
  };
  by_caller: { name: string; count: number; kept: number; part: number; overdue: number; promised: number; received: number }[];
  rows: PledgeRow[];
}

export function stateOf(p: { promised: number | null; received: number; gifts: number; due_day: string }, today: string): PledgeState {
  if (p.gifts > 0) return p.promised != null && p.received < p.promised - 0.005 ? 'part' : 'kept';
  if (p.due_day < today) return 'overdue';
  return p.due_day === today ? 'today' : 'coming';
}

export async function pledgeBoard(days: number, onlyUserId?: string): Promise<PledgeBoard> {
  const d = Math.min(365, Math.max(1, Math.floor(days) || 90));
  const today = istDate();
  const rows = (await pool.query(
    `WITH pl AS (
       SELECT r.id, r.lead_id, r.title, r.occasion, r.due_at, r.expected_amount::float8 AS promised, r.created_at AS made_at,
              to_char(r.due_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS due_day,
              l.name, l.phone, l.do_not_call,
              COALESCE(r.assigned_to, l.assigned_to) AS owner_id, ou.name AS owner, cu.name AS made_by,
              COALESCE(l.person_id, (SELECT p.id FROM live_people p
                                      WHERE right(regexp_replace(COALESCE(p.phone, ''), '\\D', '', 'g'), 10) = l.phone LIMIT 1)) AS person_id
         FROM lead_reminders r
         JOIN leads l ON l.id = r.lead_id
         LEFT JOIN users ou ON ou.id = COALESCE(r.assigned_to, l.assigned_to)
         LEFT JOIN users cu ON cu.id = r.created_by
        WHERE r.status <> 'dismissed'
          AND r.created_at >= now() - make_interval(days => $1::int)
          AND ($2::uuid IS NULL OR COALESCE(r.assigned_to, l.assigned_to) = $2::uuid OR r.created_by = $2::uuid)
     )
     SELECT pl.*, COALESCE(g.gifts, 0)::int AS gifts, COALESCE(g.amount, 0)::float8 AS received, g.first_gift_at
       FROM pl
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS gifts, SUM(dn.amount) AS amount, MIN(dn.created_at) AS first_gift_at
           FROM live_donations dn
          WHERE pl.person_id IS NOT NULL AND dn.person_id = pl.person_id
            AND dn.created_at > pl.made_at
            AND NOT EXISTS (SELECT 1 FROM lead_reminders r2
                             WHERE r2.lead_id = pl.lead_id AND r2.status <> 'dismissed' AND r2.id <> pl.id
                               AND r2.created_at > pl.made_at AND r2.created_at <= dn.created_at)
       ) g ON TRUE
      ORDER BY pl.due_at DESC
      LIMIT 3000`,
    [d, onlyUserId ?? null]
  )).rows as (Omit<PledgeRow, 'state' | 'short_by'>)[];

  const out: PledgeRow[] = rows.map((r) => {
    const state = stateOf(r, today);
    return { ...r, state, short_by: state === 'part' && r.promised != null ? Math.max(0, r.promised - r.received) : null };
  });

  const by_state: Record<PledgeState, number> = { kept: 0, part: 0, overdue: 0, today: 0, coming: 0 };
  for (const r of out) by_state[r.state]++;
  const callers = new Map<string, PledgeBoard['by_caller'][number]>();
  for (const r of out) {
    const name = r.owner ?? 'Nobody';
    const c = callers.get(name) ?? { name, count: 0, kept: 0, part: 0, overdue: 0, promised: 0, received: 0 };
    c.count++;
    if (r.state === 'kept') c.kept++;
    if (r.state === 'part') c.part++;
    if (r.state === 'overdue') c.overdue++;
    c.promised += r.promised ?? 0;
    c.received += r.received;
    callers.set(name, c);
  }
  return {
    days: d,
    today,
    totals: {
      count: out.length,
      promised: out.reduce((a, r) => a + (r.promised ?? 0), 0),
      received: out.reduce((a, r) => a + r.received, 0),
      by_state,
      overdue_amount: out.filter((r) => r.state === 'overdue').reduce((a, r) => a + (r.promised ?? 0), 0),
    },
    by_caller: [...callers.values()].sort((a, b) => b.promised - a.promised),
    rows: out,
  };
}

router.get('/', async (req, res) => {
  try {
    // A caller sees only their own; an admin can ask for "mine" too.
    const mine = req.user?.role === 'caller' || req.query.mine === 'true';
    res.json(await pledgeBoard(Number(req.query.days) || 90, mine ? req.user?.userId : undefined));
  } catch (e) {
    console.error('pledges error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the pledges.' });
  }
});

export default router;
