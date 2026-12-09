// WhatsApp campaigns: who each run was sent to, what happened to each message, who answered an invitation Yes
// or No, who gave afterwards, and who came to the temple.
//
// RUNS AND PARTS
// The WhatsApp CRM sends a big list in parts ("Karthika Ekadashi 04/12/2026 (Part 3/24)"), each with its own
// campaign_id. The parts of one run share the name without the "(Part n/m)" suffix, so they are counted together
// as one campaign. A campaign with no name is its own run. Any one part's id opens the whole run.
//
// ANSWERS (an invitation sent with Yes / No quick-reply buttons)
// The donor's tap comes back as an ordinary message from them, marked reply_kind = 'button' (see parseInbound).
// Nothing extra is stored for an answer: it is read from the donor's messages, so it is right for a donor who
// changes their mind (the latest answer wins) and cannot drift out of step with the chat. What counts:
//   - a tap on a button that says yes or no in any usual wording: "Yes", "Yes, I will come", "I'm coming",
//     "Coming 🙏", "No", "Not coming", "Sorry, I can't come" (and Telugu / Hindi yes and no). A "no" wording wins
//     over a "yes" one, so "No, I cannot come" is a no. A third button that is neither ("Call me") is not counted; or
//   - a typed message that is nothing but yes / no (haan / nahi), because donors often type instead of tapping.
// A sentence that merely starts with "no" ("No problem, I will come") is NOT counted when typed: it could mean
// either, and a wrong count is worse than a missing one. The caller sees it in the chat and can decide.
// An answer belongs to the latest campaign message sent to that donor before it, within 14 days.
//
// GIVING AFTER A CAMPAIGN
// A donation counts for a campaign when the donor's number had a campaign message (not a failed one) in the
// 7 days before it. A donation counts once, for the latest such message. Recurring charges are left out: a
// standing instruction is not something a message caused.
//
// GIVING THROUGH THE CAMPAIGN LINK
// The donate link in a campaign carries utm_campaign (e.g. "ekd"), and both websites forward it to DRM on the
// donation. A run's link tag is set on its page, or defaults to its template name. A campaign link runs for its
// day only, so a run counts the tagged donations from its first send until midnight (IST) of the day of its last
// send - and never into a later run that reuses the tag (the same tag goes out every Ekadashi). This is exact (the
// donor came through the link), unlike "gave within 7 days", which also counts donors who gave some other way
// after getting the message.
//
// WHY A SEND FAILED
// WhatsApp's error says why, and the reasons need different handling:
//   not_on_whatsapp  131026 "undeliverable": usually not a WhatsApp number - remove it from the CRM, call instead
//   opted_out        the person stopped marketing messages - remove it from the CRM
//   meta_limit       131049: Meta held it back to limit marketing per person - the number is FINE; call instead,
//                    and it will get later campaigns
//   other            anything else (130472 "experiment", ...): temporary
//
// SPEED
// Answers and gifts are found from the few replies and donations back to their campaign message (an index walk
// per reply / donation), not by looking forward from each of the tens of thousands of messages sent.

import pool from '../db/pool';

// No apostrophes in these: they go inside a quoted SQL string. "can't" is matched as can.?t.
const SAYS_NO = String.raw`^\s*(no|n|nahi|nahin|not|sorry|unable|cannot|can.?t|cant|won.?t|లేదు|కాదు|రాలేను|रहने दो)(\W|$)|not (coming|able|attending|possible)|can.?not (come|attend|make)|can.?t (come|attend|make)|won.?t (come|be)|will not (come|be|attend)|unable to (come|attend)|maybe next time|next time|రాలేను|नहीं`;
const SAYS_YES = String.raw`^\s*(yes|y|haan|ha|han|ok|okay|sure|coming|attending|interested|అవును|వస్తాను|హా|हाँ|हां)(\W|$)|will come|will attend|will be there|i.?m coming|am coming|we.?re coming|are coming|వస్తాను|వస్తాము|आऊंगा|आएंगे`;
const TYPED_ANSWER = String.raw`^\s*(yes|no|haan|nahi)\W*$`;

export const CAMPAIGN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** Days after a campaign message in which a donation is counted for it. */
export const GIFT_DAYS = 7;
/** Days after a campaign message in which a Yes / No is counted for it. */
const ANSWER_DAYS = 14;
/** Rows a list screen gets at once; the export has everyone. */
export const PAGE_MAX = 500;

// A message's run is the stored column wa_messages.campaign_run (its name without "(Part n/m)", or its id when it has
// no name - see schema.sql), so a run is read through an index rather than a pattern match over every message.

const FAIL_REASON = (m: string) => `CASE
  WHEN ${m}.status <> 'failed' THEN NULL
  WHEN ${m}.error ~* '131026|undeliverable' THEN 'not_on_whatsapp'
  WHEN ${m}.error ~* '131050|stop(ped)? receiving marketing' THEN 'opted_out'
  WHEN ${m}.error ~* '131049|ecosystem' THEN 'meta_limit'
  ELSE 'other' END`;

/**
 * The CTEs every campaign query starts from, over `scope` (the outbound campaign messages wanted, as a SELECT of
 * wa_messages m with a `run` column):
 *   cm    those messages, with why each failed
 *   ans   each message's latest Yes / No
 *   gifts each message's donations in the GIFT_DAYS after it
 */
const BASE = (scope: string) => `
  cm AS (
    SELECT s.id, s.conversation_id, s.created_at, s.status, s.campaign_id, s.run, s.channel, ${FAIL_REASON('s')} AS fail_reason
      FROM (${scope}) s
  ),
  lo AS (SELECT MIN(created_at) AS t FROM cm),
  ans AS (
    SELECT DISTINCT ON (x.msg_id) x.msg_id, x.answer, x.at FROM (
      SELECT m.id AS msg_id, CASE WHEN r.body ~* '${SAYS_NO}' THEN 'no' ELSE 'yes' END AS answer, r.created_at AS at
        FROM wa_messages r
        JOIN LATERAL (
          SELECT c2.id FROM wa_messages c2
           WHERE c2.conversation_id = r.conversation_id AND c2.direction = 'outbound' AND c2.campaign_id IS NOT NULL
             AND c2.created_at < r.created_at AND c2.created_at > r.created_at - INTERVAL '${ANSWER_DAYS} days'
           ORDER BY c2.created_at DESC LIMIT 1
        ) m ON TRUE
       WHERE r.direction = 'inbound' AND r.msg_type = 'text' AND r.created_at > (SELECT t FROM lo)
         AND ((r.reply_kind = 'button' AND (r.body ~* '${SAYS_NO}' OR r.body ~* '${SAYS_YES}')) OR r.body ~* '${TYPED_ANSWER}')
    ) x
    ORDER BY x.msg_id, x.at DESC
  ),
  gifts AS (
    SELECT m.id AS msg_id, SUM(d.amount)::float8 AS amount, COUNT(*)::int AS n
      FROM live_donations d
      JOIN live_people p ON p.id = d.person_id
      JOIN wa_conversations c ON c.phone = right(regexp_replace(p.phone, '\\D', '', 'g'), 10)
      JOIN LATERAL (
        SELECT c2.id FROM wa_messages c2
         WHERE c2.conversation_id = c.id AND c2.direction = 'outbound' AND c2.campaign_id IS NOT NULL
           AND c2.status <> 'failed'
           AND c2.created_at <= d.created_at AND c2.created_at > d.created_at - INTERVAL '${GIFT_DAYS} days'
         ORDER BY c2.created_at DESC LIMIT 1
      ) m ON TRUE
     WHERE d.created_at > (SELECT t FROM lo) AND d.amount > 0 AND COALESCE(d.type, '') <> 'recurring'
     GROUP BY m.id
  )`;

const COUNTS = `
  CASE WHEN COUNT(DISTINCT cm.channel) > 1 THEN 'both' ELSE MIN(cm.channel) END AS platform,
  COUNT(*)::int AS sent,
  COUNT(*) FILTER (WHERE cm.status IN ('delivered', 'read'))::int AS delivered,
  COUNT(*) FILTER (WHERE cm.status = 'read')::int AS read,
  COUNT(*) FILTER (WHERE cm.status = 'failed')::int AS failed,
  COUNT(*) FILTER (WHERE cm.status NOT IN ('delivered', 'read', 'failed'))::int AS pending,
  COUNT(*) FILTER (WHERE cm.fail_reason = 'not_on_whatsapp')::int AS not_on_whatsapp,
  COUNT(*) FILTER (WHERE cm.fail_reason = 'opted_out')::int AS opted_out,
  COUNT(*) FILTER (WHERE cm.fail_reason = 'meta_limit')::int AS meta_limit,
  COUNT(*) FILTER (WHERE cm.fail_reason = 'other')::int AS failed_other,
  COUNT(*) FILTER (WHERE a.answer = 'yes')::int AS yes,
  COUNT(*) FILTER (WHERE a.answer = 'no')::int AS no,
  COUNT(*) FILTER (WHERE a.answer IS NULL)::int AS no_reply,
  COUNT(g.msg_id)::int AS donors,
  COALESCE(SUM(g.amount), 0)::float8 AS raised`;

export interface CampaignSummary {
  id: string;
  name: string | null;
  template: string | null;
  /** Which WhatsApp number sent it: the Flaxxa number, the Gupshup number, or both. */
  platform: 'flaxxa' | 'gupshup' | 'both';
  first_sent_at: string;
  last_sent_at: string;
  parts: number;
  /** Every message the run tried to send. */
  sent: number;
  /** Reached the phone (delivered or read). */
  delivered: number;
  read: number;
  /** WhatsApp refused or could not deliver it; split by reason below. */
  failed: number;
  not_on_whatsapp: number;
  opted_out: number;
  meta_limit: number;
  failed_other: number;
  /** Sent, but no delivery receipt yet. */
  pending: number;
  yes: number;
  no: number;
  no_reply: number;
  /** Recipients who gave in the GIFT_DAYS after their message, and how much. */
  donors: number;
  raised: number;
  /** Donations that came through the campaign's link (utm_campaign), when it has one. */
  link: LinkStats | null;
  /** Check-ins at the temple (invitations only). */
  came?: number;
  came_said_yes?: number;
  walk_ins?: number;
}

/** The list is the heaviest read (every message of the recent runs), and ticks arrive all day: a short cache keeps
    a team opening the page together from running it again and again, at the cost of counts up to 30 s old. */
const LIST_TTL_MS = 30_000;
let listCache: { at: number; limit: number; rows: CampaignSummary[] } | null = null;

/** The most recent campaign runs, newest first, each with its counts. */
export async function listCampaigns(limit = 20): Promise<CampaignSummary[]> {
  if (listCache && listCache.limit === limit && Date.now() - listCache.at < LIST_TTL_MS) return listCache.rows;
  const rows = await loadCampaigns(limit);
  listCache = { at: Date.now(), limit, rows };
  return rows;
}

async function loadCampaigns(limit: number): Promise<CampaignSummary[]> {
  const r = await pool.query(
    `WITH runs AS (
       SELECT campaign_run AS run, MIN(created_at) AS first_at
         FROM wa_messages WHERE campaign_run IS NOT NULL AND direction = 'outbound'
        GROUP BY 1 ORDER BY first_at DESC LIMIT $1
     ),
     ${BASE(`SELECT m.*, m.campaign_run AS run FROM wa_messages m
              WHERE m.direction = 'outbound' AND m.campaign_run IN (SELECT run FROM runs)`)}
     SELECT (array_agg(cm.campaign_id ORDER BY cm.created_at))[1] AS id, cm.run AS name,
            MIN(cm.created_at) AS first_sent_at, MAX(cm.created_at) AS last_sent_at,
            COUNT(DISTINCT cm.campaign_id)::int AS parts, ${COUNTS}
       FROM cm LEFT JOIN ans a ON a.msg_id = cm.id LEFT JOIN gifts g ON g.msg_id = cm.id
      GROUP BY cm.run
      ORDER BY MIN(cm.created_at) DESC`,
    [limit]
  );
  const templates = await pool.query(
    `SELECT campaign_run AS run, MAX(template_name) AS template FROM wa_messages
      WHERE campaign_run = ANY($1) AND direction = 'outbound' GROUP BY 1`,
    [r.rows.map((x) => x.name)]
  );
  const tpl = new Map(templates.rows.map((x) => [x.run as string, x.template as string | null]));
  const links = await linkStats(r.rows.map((x) => x.name as string));
  return r.rows.map((x) => ({ ...x, template: tpl.get(x.name) ?? null, link: links.get(x.name) ?? null }));
}

/** The run a campaign id belongs to, and every part's id. Null when there is no such campaign. */
async function runOf(campaignId: string): Promise<{ run: string; ids: string[] } | null> {
  const r = await pool.query(
    `WITH k AS (SELECT campaign_run AS run FROM wa_messages WHERE campaign_id = $1 AND campaign_run IS NOT NULL LIMIT 1)
     SELECT k.run, ARRAY(SELECT DISTINCT m.campaign_id FROM wa_messages m
                          WHERE m.campaign_run = k.run AND m.direction = 'outbound') AS ids
       FROM k`,
    [campaignId]
  );
  return r.rows[0] ? { run: r.rows[0].run, ids: r.rows[0].ids } : null;
}

/** One run's messages. $1 is the run. */
const RUN_SCOPE = `SELECT m.*, m.campaign_run AS run FROM wa_messages m WHERE m.campaign_run = $1 AND m.direction = 'outbound'`;

/** One campaign run's counts (any one part's id opens the whole run). */
export async function campaignSummary(campaignId: string): Promise<CampaignSummary | null> {
  const run = await runOf(campaignId);
  if (!run) return null;
  const [r, head, checks, links] = await Promise.all([
    pool.query(
      `WITH ${BASE(RUN_SCOPE)}
       SELECT ${COUNTS} FROM cm LEFT JOIN ans a ON a.msg_id = cm.id LEFT JOIN gifts g ON g.msg_id = cm.id`,
      [run.run]
    ),
    pool.query(
      `SELECT MAX(template_name) AS template, MIN(created_at) AS first_sent_at, MAX(created_at) AS last_sent_at
         FROM wa_messages WHERE campaign_run = $1 AND direction = 'outbound'`,
      [run.run]
    ),
    checkinCounts(run),
    linkStats([run.run]),
  ]);
  return {
    id: campaignId, name: run.run, parts: run.ids.length,
    template: head.rows[0].template, first_sent_at: head.rows[0].first_sent_at, last_sent_at: head.rows[0].last_sent_at,
    ...r.rows[0],
    ...checks,
    link: links.get(run.run) ?? null,
  };
}

/* ------------------------------------------------------- the campaign link */

export interface LinkStats {
  /** The utm_campaign counted, lower-case; null when the run has no link. */
  tag: string | null;
  /** Whether someone chose the tag (false: it is the template name). */
  tag_set: boolean;
  from: string;
  until: string;
  donations: number;
  donors: number;
  raised: number;
}

/** Every run with its tag and the window its link counts in (see GIVING THROUGH THE CAMPAIGN LINK). */
const LINK_WINDOWS = `
  runs_all AS (
    SELECT m.campaign_run AS run, MIN(m.created_at) AS first_at, MAX(m.created_at) AS last_at, MAX(m.template_name) AS tpl
      FROM wa_messages m WHERE m.campaign_run IS NOT NULL AND m.direction = 'outbound' GROUP BY 1
  ),
  tagged AS (
    SELECT ra.run, ra.first_at, ra.last_at, NULLIF(lower(btrim(COALESCE(t.utm_campaign, ra.tpl, ''))), '') AS tag, (t.run IS NOT NULL) AS tag_set
      FROM runs_all ra LEFT JOIN wa_campaign_tags t ON t.run = ra.run
  ),
  windows AS (
    SELECT a.run, a.tag, a.tag_set, a.first_at,
           -- The session runs in IST (db/pool.ts), so this is the midnight that ends the campaign's day.
           LEAST(date_trunc('day', a.last_at) + INTERVAL '1 day',
                 COALESCE((SELECT MIN(b.first_at) FROM tagged b WHERE b.tag = a.tag AND b.first_at > a.first_at), 'infinity'::timestamptz)) AS until
      FROM tagged a
  )`;

/** What a link donation must be: tagged, in the run's window, not a recurring charge (a standing instruction is not
    a click). $1 tag, $2 from, $3 until. */
const LINK_DONATION = `lower(d.utm_campaign) = $1 AND d.created_at >= $2 AND d.created_at < $3
  AND d.amount > 0 AND COALESCE(d.type, '') <> 'recurring'`;

/** Donations through each run's link. */
export async function linkStats(runs: string[]): Promise<Map<string, LinkStats>> {
  if (!runs.length) return new Map();
  const r = await pool.query(
    `WITH ${LINK_WINDOWS}
     SELECT w.run, w.tag, w.tag_set, w.first_at AS "from", w.until,
            COUNT(d.id)::int AS donations, COUNT(DISTINCT d.person_id)::int AS donors, COALESCE(SUM(d.amount), 0)::float8 AS raised
       FROM windows w
       LEFT JOIN live_donations d
         ON w.tag IS NOT NULL AND lower(d.utm_campaign) = w.tag
        AND d.created_at >= w.first_at AND d.created_at < w.until
        AND d.amount > 0 AND COALESCE(d.type, '') <> 'recurring'
      WHERE w.run = ANY($1)
      GROUP BY w.run, w.tag, w.tag_set, w.first_at, w.until`,
    [runs]
  );
  return new Map(
    r.rows.map((x) => [
      x.run as string,
      { tag: x.tag, tag_set: x.tag_set, from: x.from, until: x.until, donations: x.donations, donors: x.donors, raised: x.raised },
    ])
  );
}

export interface LinkDonation {
  /** The donor in DRM, to open their profile. */
  person_id: string | null;
  name: string | null;
  phone: string | null;
  amount: number;
  given_at: string;
  utm_source: string | null;
  utm_medium: string | null;
  page: string | null;
  /** Whether this number was sent the campaign (false: the link was forwarded, or they gave with another number). */
  was_sent: boolean;
  /** The donor's giving in DRM, all time (this gift included). */
  gifts: number;
  total_given: number;
  first_given_at: string | null;
}

export interface LinkSource { utm_source: string | null; utm_medium: string | null; donations: number; raised: number }

/** The donations through a run's link, newest first, and a split by utm_source / utm_medium. `limit` null: everyone. */
export async function linkDonations(
  campaignId: string,
  limit: number | null = PAGE_MAX
): Promise<{ link: LinkStats | null; rows: LinkDonation[]; sources: LinkSource[] } | null> {
  const run = await runOf(campaignId);
  if (!run) return null;
  const link = (await linkStats([run.run])).get(run.run) ?? null;
  if (!link?.tag) return { link, rows: [], sources: [] };
  const [rows, sources] = await Promise.all([
    pool.query(
      `SELECT p.id AS person_id, COALESCE(NULLIF(d.given_name, ''), p.name) AS name, p.phone, d.amount::float8 AS amount, d.created_at AS given_at,
              d.utm_source, d.utm_medium, d.source_page AS page,
              COALESCE(h.gifts, 0) AS gifts, COALESCE(h.total, 0)::float8 AS total_given, h.first_at AS first_given_at,
              EXISTS (SELECT 1 FROM wa_conversations c JOIN wa_messages m ON m.conversation_id = c.id
                       WHERE c.phone = right(regexp_replace(p.phone, '\\D', '', 'g'), 10)
                         AND m.campaign_run = $4 AND m.direction = 'outbound') AS was_sent
         FROM live_donations d LEFT JOIN live_people p ON p.id = d.person_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS gifts, SUM(x.amount) AS total, MIN(x.created_at) AS first_at
             FROM live_donations x WHERE x.person_id = d.person_id AND x.amount > 0
         ) h ON d.person_id IS NOT NULL
        WHERE ${LINK_DONATION}
        ORDER BY d.created_at DESC ${limit ? `LIMIT ${Number(limit)}` : ''}`,
      [link.tag, link.from, link.until, run.run]
    ),
    pool.query(
      `SELECT d.utm_source, d.utm_medium, COUNT(*)::int AS donations, SUM(d.amount)::float8 AS raised
         FROM live_donations d WHERE ${LINK_DONATION} GROUP BY 1, 2 ORDER BY raised DESC`,
      [link.tag, link.from, link.until]
    ),
  ]);
  return { link, rows: rows.rows, sources: sources.rows };
}

/** The link donations as CSV (everyone). */
export async function linkCsv(campaignId: string): Promise<string | null> {
  const r = await linkDonations(campaignId, null);
  if (!r) return null;
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Name', 'Phone', 'Amount (Rs)', 'Given at', 'utm_source', 'utm_medium', 'Page', 'Was sent the campaign', 'Times given (all time)', 'Total given (Rs, all time)', 'First gift'].map(q).join(',')];
  for (const d of r.rows) {
    lines.push([d.name ?? '', d.phone ?? '', d.amount, new Date(d.given_at).toISOString(), d.utm_source ?? '', d.utm_medium ?? '', d.page ?? '', d.was_sent ? 'Yes' : 'No', d.gifts, d.total_given, d.first_given_at ? new Date(d.first_given_at).toISOString().slice(0, 10) : ''].map(q).join(','));
  }
  return '﻿' + lines.join('\n');
}

/** utm_campaign values on donations in the week after a run started: the likely tags, to pick from. */
export async function tagSuggestions(campaignId: string): Promise<{ tag: string; donations: number; raised: number }[] | null> {
  const run = await runOf(campaignId);
  if (!run) return null;
  const r = await pool.query(
    `WITH s AS (SELECT MIN(created_at) AS t FROM wa_messages WHERE campaign_run = $1 AND direction = 'outbound')
     SELECT lower(d.utm_campaign) AS tag, COUNT(*)::int AS donations, SUM(d.amount)::float8 AS raised
       FROM live_donations d, s
      WHERE d.utm_campaign IS NOT NULL AND btrim(d.utm_campaign) <> ''
        AND d.created_at >= s.t AND d.created_at < s.t + INTERVAL '7 days'
      GROUP BY 1 ORDER BY donations DESC LIMIT 8`,
    [run.run]
  );
  return r.rows;
}

/** Set a run's link tag. '' means the campaign had no link; null goes back to the template name. */
export async function setTag(campaignId: string, tag: string | null, userId: string | null): Promise<boolean> {
  const run = await runOf(campaignId);
  if (!run) return false;
  if (tag === null) {
    await pool.query(`DELETE FROM wa_campaign_tags WHERE run = $1`, [run.run]);
  } else {
    await pool.query(
      `INSERT INTO wa_campaign_tags (run, utm_campaign, set_by) VALUES ($1, $2, $3)
       ON CONFLICT (run) DO UPDATE SET utm_campaign = EXCLUDED.utm_campaign, set_by = EXCLUDED.set_by, set_at = NOW()`,
      [run.run, tag.trim().toLowerCase().slice(0, 120), userId]
    );
  }
  listCache = null; // the list shows each run's link amount
  return true;
}

/* ------------------------------------------------------------------ people */

export const TABS = [
  'all', 'delivered', 'read', 'pending', 'failed', 'not_on_whatsapp', 'opted_out', 'meta_limit', 'failed_other',
  'gave', 'yes', 'no', 'none', 'came', 'yes_not_came', 'walk_in',
] as const;
export type Tab = (typeof TABS)[number];

const TAB_WHERE: Record<Exclude<Tab, 'walk_in'>, string> = {
  all: 'TRUE',
  delivered: `cm.status IN ('delivered', 'read')`,
  read: `cm.status = 'read'`,
  pending: `cm.status NOT IN ('delivered', 'read', 'failed')`,
  failed: `cm.status = 'failed'`,
  not_on_whatsapp: `cm.fail_reason = 'not_on_whatsapp'`,
  opted_out: `cm.fail_reason = 'opted_out'`,
  meta_limit: `cm.fail_reason = 'meta_limit'`,
  failed_other: `cm.fail_reason = 'other'`,
  gave: `g.msg_id IS NOT NULL`,
  yes: `a.answer = 'yes'`,
  no: `a.answer = 'no'`,
  none: `a.answer IS NULL`,
  came: `ck.phone IS NOT NULL AND NOT ck.walk_in`,
  yes_not_came: `a.answer = 'yes' AND ck.phone IS NULL`,
};

export interface CampaignPerson {
  phone: string;
  name: string | null;
  status: string;
  fail_reason: string | null;
  sent_at: string;
  answer: 'yes' | 'no' | null;
  answered_at: string | null;
  gave: number | null;
  came_at: string | null;
  walk_in?: boolean;
}

/** A search box's text as a filter: digits search the phone, anything else the name. */
function searchFilter(q: string, phoneCol: string, nameCol: string, idx: number): { sql: string; value: string | null } {
  const t = q.trim();
  if (!t) return { sql: '', value: null };
  const digits = t.replace(/\D/g, '');
  if (digits.length >= 3 && digits.length === t.replace(/[\s+-]/g, '').length) {
    return { sql: ` AND ${phoneCol} LIKE $${idx}`, value: `%${digits.slice(-10)}%` };
  }
  return { sql: ` AND ${nameCol} ILIKE $${idx}`, value: `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%` };
}

/**
 * The people in one tab of a campaign run, Yes answers and givers first. `limit` null means everyone (the export).
 * Answers { rows, total } so the screen can say "showing 500 of 9,404".
 */
export async function campaignPeople(
  campaignId: string,
  tab: Tab,
  q = '',
  limit: number | null = PAGE_MAX
): Promise<{ rows: CampaignPerson[]; total: number } | null> {
  const run = await runOf(campaignId);
  if (!run) return null;

  if (tab === 'walk_in') {
    const s = searchFilter(q, 'k.phone', 'k.name', 2);
    const r = await pool.query(
      `SELECT k.phone, k.name, k.checked_at AS came_at, COUNT(*) OVER ()::int AS total
         FROM wa_campaign_checkins k WHERE k.run = $1 AND k.walk_in ${s.sql}
        ORDER BY k.checked_at DESC ${limit ? `LIMIT ${Number(limit)}` : ''}`,
      s.value ? [run.run, s.value] : [run.run]
    );
    return {
      total: r.rows[0]?.total ?? 0,
      rows: r.rows.map((x) => ({
        phone: x.phone, name: x.name, came_at: x.came_at, walk_in: true,
        status: '', fail_reason: null, sent_at: '', answer: null, answered_at: null, gave: null,
      })),
    };
  }

  const s = searchFilter(q, 'c.phone', `COALESCE(NULLIF(c.display_name, ''), p.name, '')`, 2);
  const r = await pool.query(
    `WITH ${BASE(RUN_SCOPE)}
     SELECT c.phone, COALESCE(NULLIF(c.display_name, ''), p.name) AS name,
            cm.status, cm.fail_reason, cm.created_at AS sent_at, a.answer, a.at AS answered_at,
            g.amount AS gave, ck.checked_at AS came_at,
            COUNT(*) OVER ()::int AS total
       FROM cm
       JOIN wa_conversations c ON c.id = cm.conversation_id
       LEFT JOIN people p ON p.id = c.person_id
       LEFT JOIN ans a ON a.msg_id = cm.id
       LEFT JOIN gifts g ON g.msg_id = cm.id
       LEFT JOIN wa_campaign_checkins ck ON ck.run = $1 AND ck.phone = c.phone
      WHERE ${TAB_WHERE[tab]} ${s.sql}
      ORDER BY (a.answer = 'yes') DESC NULLS LAST, g.amount DESC NULLS LAST, (a.answer = 'no') DESC NULLS LAST,
               COALESCE(NULLIF(c.display_name, ''), p.name), c.phone
      ${limit ? `LIMIT ${Number(limit)}` : ''}`,
    s.value ? [run.run, s.value] : [run.run]
  );
  return { total: r.rows[0]?.total ?? 0, rows: r.rows.map(({ total: _t, ...x }) => x as CampaignPerson) };
}

/** A tab as a CSV file (everyone in it, not just the first page). */
export async function campaignCsv(campaignId: string, tab: Tab): Promise<string | null> {
  const r = await campaignPeople(campaignId, tab, '', null);
  if (!r) return null;
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const statusLabel = (p: CampaignPerson) =>
    p.walk_in ? 'Walk-in'
      : p.status === 'read' ? 'Read' : p.status === 'delivered' ? 'Delivered'
      : p.status === 'failed' ? `Failed - ${FAIL_LABEL[p.fail_reason ?? 'other']}` : 'Sent, not delivered yet';
  const lines = [['Name', 'Phone', 'Status', 'Answer', 'Gave (Rs)', 'Came'].map(q).join(',')];
  for (const p of r.rows) {
    lines.push([
      p.name ?? '', p.phone, statusLabel(p),
      p.answer === 'yes' ? 'Coming' : p.answer === 'no' ? 'Not coming' : '',
      p.gave ?? '', p.came_at ? 'Yes' : '',
    ].map(q).join(','));
  }
  return '﻿' + lines.join('\n');
}

const FAIL_LABEL: Record<string, string> = {
  not_on_whatsapp: 'not on WhatsApp',
  opted_out: 'stopped marketing messages',
  meta_limit: 'Meta limit (number is fine)',
  other: 'temporary',
};

/* --------------------------------------------------------------- clean-up */

/**
 * Numbers to take out of the WhatsApp CRM, across every campaign: the latest campaign message to them failed as
 * not-on-WhatsApp or opted-out, and nothing has reached them or come from them since. Meta-limited numbers are
 * NOT here: those numbers are fine.
 */
export async function cleanupNumbers(): Promise<{ phone: string; name: string | null; reason: string; failed_at: string }[]> {
  const r = await pool.query(
    `WITH last_fail AS (
       SELECT DISTINCT ON (m.conversation_id) m.conversation_id, m.created_at, ${FAIL_REASON('m')} AS reason
         FROM wa_messages m
        WHERE m.direction = 'outbound' AND m.campaign_id IS NOT NULL
        ORDER BY m.conversation_id, m.created_at DESC
     )
     SELECT c.phone, COALESCE(NULLIF(c.display_name, ''), p.name) AS name, f.reason, f.created_at AS failed_at
       FROM last_fail f
       JOIN wa_conversations c ON c.id = f.conversation_id
       LEFT JOIN people p ON p.id = c.person_id
      WHERE f.reason IN ('not_on_whatsapp', 'opted_out')
        AND NOT EXISTS (SELECT 1 FROM wa_messages x
                         WHERE x.conversation_id = f.conversation_id AND x.created_at > f.created_at
                           AND (x.direction = 'inbound' OR x.status IN ('delivered', 'read')))
      ORDER BY f.reason, name NULLS LAST, c.phone`
  );
  return r.rows;
}

/* ---------------------------------------------------------------- check-in */

const phone10 = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

async function checkinCounts(run: { run: string; ids: string[] }) {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS came, COUNT(*) FILTER (WHERE walk_in)::int AS walk_ins
       FROM wa_campaign_checkins WHERE run = $1`,
    [run.run]
  );
  const came = r.rows[0].came as number;
  const walkIns = r.rows[0].walk_ins as number;
  return { came, walk_ins: walkIns, came_said_yes: came - walkIns };
}

/** Whether this number said Yes to the run. */
async function saidYes(run: string, phone: string): Promise<boolean> {
  const r = await pool.query(
    `WITH ${BASE(`${RUN_SCOPE} AND m.conversation_id = (SELECT id FROM wa_conversations WHERE phone = $2)`)}
     SELECT 1 FROM cm JOIN ans a ON a.msg_id = cm.id WHERE a.answer = 'yes' LIMIT 1`,
    [run, phone]
  );
  return !!r.rowCount;
}

/**
 * Mark a number as come to the temple for this campaign. Anyone who did not say Yes is a walk-in (they may still be
 * a recipient who never answered). Safe to repeat: a second tap keeps the first time.
 */
export async function checkIn(
  campaignId: string,
  input: { phone: unknown; name?: unknown },
  userId: string | null
): Promise<{ ok: true; walk_in: boolean; already: boolean } | { ok: false; error: string; status: number }> {
  const run = await runOf(campaignId);
  if (!run) return { ok: false, error: 'Campaign not found', status: 404 };
  const phone = phone10(input.phone);
  if (!/^[6-9]\d{9}$/.test(phone)) return { ok: false, error: 'Enter a 10-digit mobile number.', status: 400 };
  let name = String(input.name ?? '').trim().slice(0, 200) || null;
  if (!name) {
    const n = await pool.query(
      `SELECT COALESCE(NULLIF(c.display_name, ''), p.name) AS name FROM wa_conversations c
         LEFT JOIN people p ON p.id = c.person_id WHERE c.phone = $1
       UNION ALL SELECT name FROM people WHERE phone = $1 LIMIT 1`,
      [phone]
    );
    name = n.rows[0]?.name ?? null;
  }
  const walkIn = !(await saidYes(run.run, phone));
  const r = await pool.query(
    `INSERT INTO wa_campaign_checkins (run, phone, name, walk_in, checked_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (run, phone) DO NOTHING
     RETURNING id`,
    [run.run, phone, name, walkIn, userId]
  );
  return { ok: true, walk_in: walkIn, already: !r.rowCount };
}

/** The gate screen's counters: who said Yes, who has come. Light: no giving or delivery counts. */
export async function gateCounts(campaignId: string) {
  const run = await runOf(campaignId);
  if (!run) return null;
  const [yes, checks] = await Promise.all([
    pool.query(`WITH ${BASE(RUN_SCOPE)} SELECT COUNT(*)::int AS n FROM cm JOIN ans a ON a.msg_id = cm.id WHERE a.answer = 'yes'`, [run.run]),
    checkinCounts(run),
  ]);
  return { coming: yes.rows[0].n as number, ...checks };
}

/** Undo a check-in made by mistake. */
export async function undoCheckIn(campaignId: string, phone: string): Promise<boolean> {
  const run = await runOf(campaignId);
  if (!run) return false;
  const r = await pool.query(`DELETE FROM wa_campaign_checkins WHERE run = $1 AND phone = $2`, [run.run, phone10(phone)]);
  return !!r.rowCount;
}

/**
 * The gate screen's list: with no search, the people who said Yes and have not come yet (then the latest arrivals);
 * with a search, anyone the campaign went to or who has checked in, matching it. Capped: the gate needs a short list.
 */
export async function gateList(campaignId: string, q: string): Promise<{ rows: CampaignPerson[] } | null> {
  const run = await runOf(campaignId);
  if (!run) return null;
  const s = searchFilter(q, 'x.phone', `COALESCE(x.name, '')`, 2);
  const searching = !!s.value;
  const r = await pool.query(
    `WITH ${BASE(RUN_SCOPE)},
     sent AS (
       SELECT c.phone, COALESCE(NULLIF(c.display_name, ''), p.name) AS name, a.answer
         FROM cm JOIN wa_conversations c ON c.id = cm.conversation_id
         LEFT JOIN people p ON p.id = c.person_id
         LEFT JOIN ans a ON a.msg_id = cm.id
     ),
     x AS (
       SELECT COALESCE(s.phone, k.phone) AS phone, COALESCE(k.name, s.name) AS name, s.answer,
              k.checked_at AS came_at, COALESCE(k.walk_in, FALSE) AS walk_in
         FROM sent s FULL JOIN (SELECT * FROM wa_campaign_checkins WHERE run = $1) k ON k.phone = s.phone
     )
     SELECT x.phone, x.name, x.answer, x.came_at, x.walk_in FROM x
      WHERE ${searching ? 'TRUE' : `(x.answer = 'yes' OR x.came_at IS NOT NULL)`} ${s.sql}
      ORDER BY (x.came_at IS NULL AND x.answer = 'yes') DESC, x.came_at DESC NULLS LAST, x.name NULLS LAST, x.phone
      LIMIT 100`,
    s.value ? [run.run, s.value] : [run.run]
  );
  return {
    rows: r.rows.map((x) => ({
      phone: x.phone, name: x.name, answer: x.answer, came_at: x.came_at, walk_in: x.walk_in,
      status: '', fail_reason: null, sent_at: '', answered_at: null, gave: null,
    })),
  };
}
