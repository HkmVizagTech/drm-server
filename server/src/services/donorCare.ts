// Donor care: short lists of donors worth a personal call, and the calls made to them.
//
//   held       Donors a WhatsApp campaign could not reach because Meta held the message back (error 131049:
//              Meta limits how many marketing messages one person gets; the number is fine). Per campaign run.
//              Only people who have given before - the other numbers are only in the WhatsApp CRM.
//   stopped    Regular donors - they gave in at least two different months - with no gift for SLIPPED_DAYS.
//   gave_once  Donors who gave in one month only, between SLIPPED_DAYS and ONCE_MAX_DAYS ago: the second gift
//              is the one that makes a donor. Biggest givers first; past ONCE_MAX_DAYS it is a WhatsApp job.
//
// Each list has three tabs: "To call" (never called, no answer, or a call-back that is due), "Call later"
// (a call-back still ahead) and "Done" (they said they will give, gave, said no, or the number is wrong - and on
// the held list, anyone who has given since the campaign). A donor who gives drops off "stopped" and "gave_once"
// by themselves.
//
// Calls are their own rows (donor_care_calls). Nothing here changes donations or the donor's record; the route
// also writes each call to the ordinary call log (routes/donorCare.ts).

import pool from '../db/pool';
import { displayPurposeSql } from '../utils/donationLabel';
import { namesFor, type PersonName } from './personNames';

export const LISTS = ['held', 'stopped', 'gave_once'] as const;
export type CareList = (typeof LISTS)[number];
export const OUTCOMES = ['will_give', 'gave', 'no_answer', 'call_later', 'not_interested', 'wrong_number', 'spoke'] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const TABS = ['to_call', 'later', 'done'] as const;
export type CareTab = (typeof TABS)[number];

/** Days without a gift after which a donor is on "stopped" or "gave_once". */
export const SLIPPED_DAYS = 30;
/** "gave_once" stops here: older one-time donors are for a WhatsApp campaign, not a call. */
export const ONCE_MAX_DAYS = 90;
/** A call older than this no longer counts on "stopped" / "gave_once": they may have given and slipped again since. */
const CALL_MEMORY_DAYS = 90;
const MAX_ROWS = 300;
/** The Meta per-person marketing limit (see waCampaigns.ts FAIL_REASON). */
const META_LIMIT = `m.direction = 'outbound' AND m.status = 'failed' AND m.error ~* '131049|ecosystem'`;
const FINAL = `('will_give', 'gave', 'not_interested', 'wrong_number', 'spoke')`;

/**
 * Where a donor goes after a call, from the ordinary call result (crm_dispositions) the caller chose:
 *   gave            Donated now
 *   will_give       Interested, Will donate, Will pay by QR - their day, if any, is on Follow-ups
 *   call_later      Call back later - on Follow-ups on the day
 *   not_interested  Not interested, Asked not to be called
 *   wrong_number    Wrong number, Number does not exist
 *   no_answer       any call that did not connect - stays to call
 */
export function outcomeFor(slug: string, connected: boolean, status: string | null): Outcome {
  if (status === 'converted') return 'gave';
  if (status === 'invalid') return 'wrong_number';
  if (status === 'not_interested' || status === 'dnc') return 'not_interested';
  if (!connected) return 'no_answer';
  if (slug === 'call_back') return 'call_later';
  if (status === 'interested' || status === 'callback') return 'will_give';
  return 'spoke';
}

/* ------------------------------------------------------------ who is calling whom right now */

// When a caller taps Call, the donor is marked as theirs for CALLING_MINUTES so a second caller sees
// "Being called by Radha" instead of ringing the same person. Kept in memory: it only has to last a call, and one
// server runs DRM. Saving the result clears it.
const CALLING_MINUTES = 15;
const calling = new Map<string, { userId: string; name: string; at: number }>();
export function markCalling(personId: string, userId: string, name: string): void {
  calling.set(personId, { userId, name, at: Date.now() });
}
export function clearCalling(personId: string): void {
  calling.delete(personId);
}
function callingBy(personId: string, me: string | undefined): string | null {
  const c = calling.get(personId);
  if (!c) return null;
  if (Date.now() - c.at > CALLING_MINUTES * 60_000) {
    calling.delete(personId);
    return null;
  }
  return c.userId === me ? null : c.name;
}

/* ------------------------------------------------------------------------------ the lists */

export interface HeldRun { run: string; sent_at: string; held: number }

/** Campaign runs that had messages held back by Meta, newest first. */
export async function heldRuns(): Promise<HeldRun[]> {
  const r = await pool.query(
    `SELECT m.campaign_run AS run, MIN(m.created_at) AS sent_at, COUNT(DISTINCT m.conversation_id)::int AS held
       FROM wa_messages m
      WHERE m.campaign_run IS NOT NULL AND ${META_LIMIT}
      GROUP BY 1 ORDER BY 2 DESC LIMIT 12`
  );
  return r.rows;
}

export interface CareRow {
  person_id: string;
  name: string;
  phone: string;
  gifts: number;
  total: number;
  months: number;
  first_at: string;
  last_at: string;
  last_amount: number;
  /** What the last gift was for, as a person would say it. */
  last_purpose: string | null;
  /** Where the last gift came from: the site (hkmv, annadan, drm) and its page (/donations, /ekadashi ...). */
  last_site: string | null;
  last_page: string | null;
  monthly: boolean;
  /** held: when the campaign message was held back. */
  held_at: string | null;
  /** held: they have given since the campaign went out. */
  gave_since: boolean;
  outcome: Outcome | null;
  note: string | null;
  follow_up_on: string | null;
  called_at: string | null;
  called_by_name: string | null;
  /** The ordinary call result the caller chose (crm_dispositions), and its label. */
  disposition: string | null;
  disposition_label: string | null;
  no_answers: number;
  tab: CareTab;
  /** Another caller tapped Call on this donor in the last few minutes. */
  calling_by: string | null;
}

/** A page as one spelling: "donations", "/donations/" and "/Donations" are the same page. */
const PAGE = (col: string) => `NULLIF('/' || btrim(lower(btrim(COALESCE(${col}, ''))), '/'), '/')`;

/** The donor has given even once through the website's /donations page or a page under it (/donations/janmashtami2
 *  ...): left out of every Donor care list, whatever their other gifts came through. */
const FROM_DONATIONS_PAGE = `EXISTS (
  SELECT 1 FROM live_donations dx
   WHERE dx.person_id = base.person_id
     AND (${PAGE('dx.source_page')} = '/donations' OR ${PAGE('dx.source_page')} LIKE '/donations/%')
)`;

/** Narrow a list to the donors whose last gift came from one site and/or page. */
/** min / max are on what the donor has given in all (the Given column), in rupees. */
export interface SourceFilter { site?: string; page?: string; min?: number; max?: number }
function filterSql(f: SourceFilter): string {
  const parts: string[] = [];
  // Inlined, so both the counts and the rows can use it whatever their parameters - which is why only these
  // characters are let through (no quote can reach the SQL).
  if (f.site && /^[a-z0-9_-]{1,20}$/.test(f.site)) parts.push(f.site === 'none' ? `r.last_site IS NULL` : `r.last_site = '${f.site}'`);
  if (f.page && /^\/[a-z0-9_\-./]{0,119}$/.test(f.page)) parts.push(f.page === '/' ? `r.last_page IS NULL` : `r.last_page = '${f.page}'`);
  // Numbers only, so they can be inlined like the two above.
  if (typeof f.min === 'number' && Number.isFinite(f.min) && f.min > 0) parts.push(`r.total >= ${Math.floor(f.min)}`);
  if (typeof f.max === 'number' && Number.isFinite(f.max) && f.max > 0) parts.push(`r.total <= ${Math.floor(f.max)}`);
  return parts.length ? `AND ${parts.join(' AND ')}` : '';
}

const STATS = `
  SELECT d.person_id, COUNT(*)::int AS gifts, SUM(d.amount)::float8 AS total, MIN(d.created_at) AS first_at,
         MAX(d.created_at) AS last_at, COUNT(DISTINCT date_trunc('month', d.created_at))::int AS months,
         bool_or(d.type = 'recurring') AS recurring
    FROM live_donations d
   WHERE d.amount > 0`;

/** The SQL for one list: every candidate with their giving, latest call and tab. $1 list, $2 context. */
function listSql(list: CareList): string {
  let cand: string;
  if (list === 'held') {
    cand = `held AS (
           SELECT c.phone, MIN(m.created_at) AS held_at
             FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id
            WHERE m.campaign_run = $2 AND ${META_LIMIT}
            GROUP BY 1
         ),
         cand AS (
           SELECT DISTINCT ON (p.id) p.id AS person_id, h.held_at
             FROM held h JOIN live_people p ON right(regexp_replace(p.phone, '\\D', '', 'g'), 10) = h.phone
            ORDER BY p.id, h.held_at
         ),
         st AS (${STATS} AND d.person_id IN (SELECT person_id FROM cand) GROUP BY 1)`;
  } else {
    const who =
      list === 'stopped'
        ? `months >= 2 AND last_at < NOW() - INTERVAL '${SLIPPED_DAYS} days'`
        : `months = 1 AND last_at < NOW() - INTERVAL '${SLIPPED_DAYS} days' AND last_at >= NOW() - INTERVAL '${ONCE_MAX_DAYS} days'`;
    cand = `st AS (${STATS} AND d.person_id IS NOT NULL GROUP BY 1),
         cand AS (SELECT person_id, NULL::timestamptz AS held_at FROM st WHERE ${who})`;
  }
  const callAge = list === 'held' ? '' : `AND k.called_at >= NOW() - INTERVAL '${CALL_MEMORY_DAYS} days'`;
  return `
    WITH ${cand},
    base AS (
      SELECT p.id AS person_id, p.name, p.phone, st.gifts, st.total, st.months, st.first_at, st.last_at,
             lg.amount AS last_amount, lg.purpose AS last_purpose, lg.site AS last_site, lg.page AS last_page,
             (st.recurring OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.person_id = p.id)) AS monthly,
             cand.held_at,
             (cand.held_at IS NOT NULL AND st.last_at >= cand.held_at) AS gave_since,
             lc.outcome, lc.note, to_char(lc.follow_up_on, 'YYYY-MM-DD') AS follow_up_on, lc.called_at,
             u.name AS called_by_name, lc.disposition, cd.label AS disposition_label, COALESCE(na.n, 0) AS no_answers
        FROM cand
        JOIN st ON st.person_id = cand.person_id
        JOIN live_people p ON p.id = cand.person_id
        LEFT JOIN LATERAL (
          SELECT x.amount::float8 AS amount, ${displayPurposeSql('x.purpose', 'x.source_page')} AS purpose,
                 NULLIF(btrim(x.source_site), '') AS site, ${PAGE('x.source_page')} AS page
            FROM live_donations x WHERE x.person_id = p.id AND x.amount > 0
           ORDER BY x.created_at DESC LIMIT 1
        ) lg ON TRUE
        LEFT JOIN LATERAL (
          SELECT k.outcome, k.note, k.follow_up_on, k.called_at, k.called_by, k.disposition FROM donor_care_calls k
           WHERE k.person_id = p.id AND k.list = $1 AND k.context = $2 ${callAge}
           ORDER BY k.called_at DESC LIMIT 1
        ) lc ON TRUE
        LEFT JOIN users u ON u.id = lc.called_by
        LEFT JOIN crm_dispositions cd ON cd.slug = lc.disposition
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS n FROM donor_care_calls k
           WHERE k.person_id = p.id AND k.list = $1 AND k.context = $2 AND k.outcome = 'no_answer' ${callAge}
        ) na ON TRUE
    ),
    r AS (
      SELECT base.*,
             -- A call-back stays under "Call later": on its day it is on the Follow-ups page, the one place
             -- every caller already works their call-backs, so it is not listed twice.
             CASE WHEN gave_since OR outcome IN ${FINAL} THEN 'done'
                  WHEN outcome = 'call_later' THEN 'later'
                  ELSE 'to_call' END AS tab
        FROM base
       -- Donors who have given even once through the website's general /donations pages (/donations,
       -- /donations/janmashtami2 ...) are not called from Donor care.
       WHERE NOT ${FROM_DONATIONS_PAGE}
    )`;
}

const COUNTS = `SELECT COUNT(*) FILTER (WHERE tab = 'to_call')::int AS to_call, COUNT(*) FILTER (WHERE tab = 'later')::int AS later,
                       COUNT(*) FILTER (WHERE tab = 'done')::int AS done, COUNT(*)::int AS donors,
                       COALESCE(SUM(total), 0)::float8 AS given
                  FROM r`;

export interface CareCounts { to_call: number; later: number; done: number; donors: number; given: number }

/** The size of every list, for the cards at the top of the page. */
export async function careSummary(heldRun: string, source: SourceFilter = {}): Promise<Record<CareList, CareCounts>> {
  const empty: CareCounts = { to_call: 0, later: 0, done: 0, donors: 0, given: 0 };
  const only = `WHERE TRUE ${filterSql(source)}`;
  const [held, stopped, once] = await Promise.all([
    heldRun ? pool.query(`${listSql('held')} ${COUNTS} ${only}`, ['held', heldRun]).then((r) => r.rows[0]) : Promise.resolve(empty),
    pool.query(`${listSql('stopped')} ${COUNTS} ${only}`, ['stopped', '']).then((r) => r.rows[0]),
    pool.query(`${listSql('gave_once')} ${COUNTS} ${only}`, ['gave_once', '']).then((r) => r.rows[0]),
  ]);
  return { held, stopped, gave_once: once };
}

export interface CareListResult {
  counts: Record<CareTab, number>;
  donors: number;
  given: number;
  rows: CareRow[];
  total: number;
}

export interface CareSource { site: string | null; page: string | null; donors: number }

export async function careList(
  list: CareList,
  context: string,
  tab: CareTab,
  q: string,
  me?: string,
  source: SourceFilter = {}
): Promise<CareListResult & { sources: CareSource[] }> {
  const sql = listSql(list);
  const only = filterSql(source);
  const term = q.trim();
  const digits = term.replace(/\D/g, '');
  const search = term ? `AND (r.name ILIKE '%' || $4 || '%' ${digits.length >= 3 ? `OR r.phone LIKE '%' || $5 || '%'` : ''})` : '';
  const params: unknown[] = [list, context, tab];
  if (term) params.push(term.replace(/[%_\\]/g, (c) => '\\' + c));
  if (term && digits.length >= 3) params.push(digits);
  const [counts, rows, sources] = await Promise.all([
    pool.query(`${sql} ${COUNTS} WHERE TRUE ${only}`, [list, context]),
    pool.query(
      `${sql}
       SELECT r.*, COUNT(*) OVER ()::int AS full_count FROM r
        WHERE r.tab = $3 ${search} ${only}
        ORDER BY ${tab === 'done' ? 'r.called_at DESC NULLS LAST, r.total DESC' : tab === 'later' ? 'r.follow_up_on, r.total DESC' : 'r.total DESC, r.last_at DESC'}
        LIMIT ${MAX_ROWS}`,
      params
    ),
    // Where the whole list's last gifts came from, for the filter (not narrowed by it).
    pool.query(`${sql} SELECT r.last_site AS site, r.last_page AS page, COUNT(*)::int AS donors FROM r GROUP BY 1, 2 ORDER BY 3 DESC`, [list, context]),
  ]);
  const c = counts.rows[0];
  return {
    counts: { to_call: c.to_call, later: c.later, done: c.done },
    donors: c.donors,
    given: c.given,
    rows: rows.rows.map(({ full_count: _f, ...row }) => ({ ...row, calling_by: callingBy(row.person_id, me) }) as CareRow),
    total: rows.rows[0]?.full_count ?? 0,
    sources: sources.rows,
  };
}

/* ------------------------------------------------------------------- one donor, before the call */

export interface CareBrief {
  person: { id: string; name: string; phone: string; email: string | null };
  names: PersonName[];
  donations: { at: string; amount: number; purpose: string | null; given_name: string | null; sevak_name: string | null; type: string; site: string | null; page: string | null }[];
  calls: { at: string; list: string; context: string; outcome: Outcome; result: string | null; note: string | null; follow_up_on: string | null; by: string | null }[];
  /** The donor's lead in the calling system, when they have one: another caller may be working them. */
  lead: { status: string; status_label: string | null; owner: string | null; next_follow_up_at: string | null } | null;
}

/** Everything a caller needs on screen while talking to the donor. */
export async function careBrief(personId: string): Promise<CareBrief | null> {
  const p = (await pool.query(`SELECT id, name, phone, email FROM live_people WHERE id = $1`, [personId])).rows[0];
  if (!p) return null;
  const phone = String(p.phone ?? '').replace(/\D/g, '').slice(-10);
  const [names, donations, calls, lead] = await Promise.all([
    namesFor(personId).catch(() => [] as PersonName[]),
    pool.query(
      `SELECT d.created_at AS at, d.amount::float8 AS amount, ${displayPurposeSql('d.purpose', 'd.source_page')} AS purpose,
              NULLIF(btrim(d.given_name), '') AS given_name, NULLIF(btrim(d.sevak_name), '') AS sevak_name, d.type,
              NULLIF(btrim(d.source_site), '') AS site, ${PAGE('d.source_page')} AS page
         FROM live_donations d WHERE d.person_id = $1 AND d.amount > 0 ORDER BY d.created_at DESC LIMIT 12`,
      [personId]
    ),
    pool.query(
      `SELECT k.called_at AS at, k.list, k.context, k.outcome, cd.label AS result, k.note, to_char(k.follow_up_on, 'YYYY-MM-DD') AS follow_up_on, u.name AS by
         FROM donor_care_calls k LEFT JOIN users u ON u.id = k.called_by LEFT JOIN crm_dispositions cd ON cd.slug = k.disposition
        WHERE k.person_id = $1 ORDER BY k.called_at DESC LIMIT 10`,
      [personId]
    ),
    phone.length === 10
      ? pool.query(
          `SELECT l.status, s.label AS status_label, u.name AS owner, l.next_follow_up_at
             FROM leads l LEFT JOIN crm_statuses s ON s.slug = l.status LEFT JOIN users u ON u.id = l.assigned_to
            WHERE l.phone = $1 LIMIT 1`,
          [phone]
        )
      : Promise.resolve({ rows: [] }),
  ]);
  return {
    person: { id: p.id, name: p.name, phone: p.phone, email: p.email ?? null },
    names,
    donations: donations.rows,
    calls: calls.rows,
    lead: lead.rows[0] ?? null,
  };
}

/* -------------------------------------------------------------------------------- export, save */

const OUTCOME_LABEL: Record<Outcome, string> = {
  will_give: 'Will give',
  gave: 'Gave',
  no_answer: 'No answer',
  call_later: 'Call later',
  not_interested: 'Not interested',
  wrong_number: 'Wrong number',
  spoke: 'Spoke',
};

/** The whole list as CSV, every tab. */
export async function careCsv(list: CareList, context: string, source: SourceFilter = {}): Promise<string> {
  const r = await pool.query(`${listSql(list)} SELECT * FROM r WHERE TRUE ${filterSql(source)} ORDER BY total DESC`, [list, context]);
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const day = (v: unknown) => (v ? new Date(v as string).toISOString().slice(0, 10) : '');
  const tabName: Record<CareTab, string> = { to_call: 'To call', later: 'Call later', done: 'Done' };
  const lines = [
    ['Name', 'Phone', 'Total given (Rs)', 'Times given', 'Months given in', 'First gift', 'Last gift', 'Last gift (Rs)', 'Last gift for', 'Last gift site', 'Last gift page', 'Monthly donor',
      ...(list === 'held' ? ['Gave since the campaign'] : []), 'Status', 'Last call', 'Call result', 'Outcome', 'Note', 'Call back on', 'Called by'].map(q).join(','),
  ];
  for (const x of r.rows as CareRow[]) {
    lines.push(
      [x.name, x.phone, x.total, x.gifts, x.months, day(x.first_at), day(x.last_at), x.last_amount, x.last_purpose ?? '', x.last_site ?? '', x.last_page ?? '', x.monthly ? 'Yes' : 'No',
        ...(list === 'held' ? [x.gave_since ? 'Yes' : 'No'] : []), tabName[x.tab], day(x.called_at), x.disposition_label ?? '', x.outcome ? OUTCOME_LABEL[x.outcome] : '',
        x.note ?? '', x.follow_up_on ?? '', x.called_by_name ?? ''].map(q).join(',')
    );
  }
  return '﻿' + lines.join('\n');
}

/** Save one call. Returns false when the donor does not exist. */
export async function logCall(
  list: CareList,
  context: string,
  personId: string,
  outcome: Outcome,
  note: string | null,
  followUpOn: string | null,
  userId: string | null,
  disposition: string | null = null
): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO donor_care_calls (person_id, list, context, outcome, note, follow_up_on, called_by, disposition)
     SELECT p.id, $2, $3, $4, $5, $6::date, $7, $8 FROM people p WHERE p.id = $1
     RETURNING id`,
    [personId, list, context, outcome, note, followUpOn, userId, disposition]
  );
  if (r.rowCount) clearCalling(personId);
  return (r.rowCount ?? 0) > 0;
}

/* ------------------------------------------------------------ what the calls brought in */

/** A gift this soon after a connected call counts as "gave after the call". */
export const GAVE_AFTER_DAYS = 14;

export interface CareResultRow {
  call_id: string;
  person_id: string;
  name: string;
  phone: string;
  list: CareList;
  outcome: Outcome;
  called_at: string;
  called_by_name: string | null;
  gifts: number;
  amount: number;
  first_gift_at: string | null;
}

export interface CareResults {
  days: number;
  window_days: number;
  totals: { calls: number; donors_called: number; donors_gave: number; amount: number; gifts: number };
  by_caller: { name: string; calls: number; donors_gave: number; amount: number }[];
  by_list: { list: CareList; calls: number; donors_gave: number; amount: number }[];
  /** The calls that were followed by a gift, newest first. */
  rows: CareResultRow[];
}

/**
 * Did Donor care work? Every connected Donor care call in the last `days` days, with what the donor gave in the
 * GAVE_AFTER_DAYS days after it.
 *
 * - Only calls that reached the donor count (not "no answer", not "wrong number"): a gift ten days after a call
 *   nobody picked up is not the call's.
 * - A gift counts for the NEWEST connected call before it, so a donor rung twice in two weeks is not counted twice.
 * - Any gift counts - website, QR or anything else - because a donor usually just pays after the call. The screen
 *   says "gave after the call", not "raised by the call": it may have happened anyway, but it is the best sign there is.
 */
export async function careResults(days: number): Promise<CareResults> {
  const d = Math.min(365, Math.max(1, Math.floor(days) || 30));
  const rows = (await pool.query(
    `SELECT k.id AS call_id, k.person_id, p.name, p.phone, k.list, k.outcome, k.called_at, u.name AS called_by_name,
            COALESCE(g.gifts, 0)::int AS gifts, COALESCE(g.amount, 0)::float8 AS amount, g.first_gift_at
       FROM donor_care_calls k
       JOIN live_people p ON p.id = k.person_id
       LEFT JOIN users u ON u.id = k.called_by
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS gifts, SUM(dn.amount) AS amount, MIN(dn.created_at) AS first_gift_at
           FROM live_donations dn
          WHERE dn.person_id = k.person_id
            AND dn.created_at > k.called_at
            AND dn.created_at <= k.called_at + make_interval(days => $2::int)
            AND NOT EXISTS (SELECT 1 FROM donor_care_calls k2
                             WHERE k2.person_id = k.person_id AND k2.outcome NOT IN ('no_answer', 'wrong_number')
                               AND k2.called_at > k.called_at AND k2.called_at <= dn.created_at)
       ) g ON TRUE
      WHERE k.called_at >= now() - make_interval(days => $1::int)
        AND k.outcome NOT IN ('no_answer', 'wrong_number')
      ORDER BY k.called_at DESC
      LIMIT 5000`,
    [d, GAVE_AFTER_DAYS]
  )).rows as CareResultRow[];

  const sum = (xs: CareResultRow[]) => ({
    calls: xs.length,
    donors_gave: new Set(xs.filter((x) => x.gifts > 0).map((x) => x.person_id)).size,
    amount: xs.reduce((a, x) => a + x.amount, 0),
  });
  const group = <T extends string | null>(key: (x: CareResultRow) => T) => {
    const m = new Map<T, CareResultRow[]>();
    for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
    return [...m.entries()];
  };
  return {
    days: d,
    window_days: GAVE_AFTER_DAYS,
    totals: {
      ...sum(rows),
      donors_called: new Set(rows.map((x) => x.person_id)).size,
      gifts: rows.reduce((a, x) => a + x.gifts, 0),
    },
    by_caller: group((x) => x.called_by_name).map(([name, xs]) => ({ name: name ?? 'Someone', ...sum(xs) })).sort((a, b) => b.amount - a.amount),
    by_list: group((x) => x.list).map(([list, xs]) => ({ list: list as CareList, ...sum(xs) })),
    rows: rows.filter((x) => x.gifts > 0).slice(0, 300),
  };
}
