// Every query in this file is a display or a total, so every one reads live_people and
// live_donations: a donor marked hidden is not shown here and their money is not
// added up. See HIDING A DONOR WITHOUT DELETING THEM in db/schema.sql.
import { Router } from 'express';
import { DONATIONS_PAGE_REASON } from '../services/donationsPageRule';
import pool from '../db/pool';
import { authenticate } from '../middleware/auth';
import { displayPurposeSql } from '../utils/donationLabel';
import { REALLY_ACTIVE } from '../utils/subscriptionActive';
import {
  GROUP_LABELS,
  canonPageSql,
  pageGroupSql,
  type PageGroup,
} from '../utils/pageGroups';

const router = Router();
router.use(authenticate);

// Page attribution lives in utils/pageGroups.ts so the dashboard, the page
// breakdown and the donations filter all classify a row the same way. See that
// file for the taxonomy and how to add a page.
const CANON_PAGE = canonPageSql('source_page');
const PAGE_GROUP = pageGroupSql('source_page', 'source_site');

// The order the buckets are presented in, everywhere.
const GROUP_ORDER: PageGroup[] = ['donations', 'donate', 'other', 'unattributed'];

// Donation summary by period
router.get('/donations/period', async (req, res) => {
  const { period = 'month', purpose } = req.query;
  let groupBy: string;
  switch (period) {
    case 'day': groupBy = "date_trunc('day', created_at)"; break;
    case 'year': groupBy = "date_trunc('year', created_at)"; break;
    default: groupBy = "date_trunc('month', created_at)";
  }

  let query = `SELECT ${groupBy} as period, purpose, SUM(amount) as total, COUNT(*) as count
               FROM live_donations`;
  const values: unknown[] = [];
  if (purpose) {
    query += ' WHERE purpose = $1';
    values.push(purpose);
  }
  query += ` GROUP BY ${groupBy}, purpose ORDER BY period DESC`;
  const result = await pool.query(query, values);
  res.json(result.rows);
});

// Top donors
router.get('/donors/top', async (req, res) => {
  const { limit = '10', period } = req.query;
  let query = `SELECT p.id, p.name, p.phone, SUM(d.amount) as total_donated, COUNT(d.id) as donation_count
               FROM live_people p JOIN live_donations d ON p.id = d.person_id`;
  const values: unknown[] = [];
  if (period) {
    // Parameterised, and a number rather than text.
    //
    // This line used to interpolate req.query.period straight into the SQL. A
    // period of `1' UNION SELECT id, email, password_hash, 1, 1 FROM users--`
    // returned every account's password hash in a JSON response, to anyone
    // signed in who was not a caller. It is the only interpolation in this
    // file that was not a constant from a switch or a shared helper - which is
    // exactly how one gets missed.
    //
    // Clamped as well as bound: make_interval rejects nothing, and a period of
    // ten million months is a table scan somebody can fire at will.
    const months = Math.min(600, Math.max(1, Math.round(Number(period) || 12)));
    query += ` WHERE d.created_at >= NOW() - make_interval(months => $${values.length + 1}::int)`;
    values.push(months);
  }
  // Grouped by every column selected, not just p.id. Postgres lets a query select
  // p.name and p.phone while grouping only by p.id when p is a TABLE, because the
  // primary key decides them. A view has no primary key to rely on, so reading
  // live_people with the shorter form is an error - which is what took this and
  // the dashboard's own top-donors list down when they were moved onto the view.
  query += ` GROUP BY p.id, p.name, p.phone ORDER BY total_donated DESC LIMIT $${values.length + 1}`;
  values.push(Math.min(500, Math.max(1, Number(limit) || 10)));
  const result = await pool.query(query, values);
  res.json(result.rows);
});

// People count by role
router.get('/people/roles', async (_req, res) => {
  const result = await pool.query(`
    SELECT unnest(roles) as role, COUNT(*) as count
    FROM live_people
    GROUP BY role
    ORDER BY count DESC
  `);
  res.json(result.rows);
});

// Where people are. A person's place is where they live, else where prasadam goes. City and state are tidied
// (trimmed, one capitalisation) so "NAGERCOIL" and "Nagercoil" count as one.
const place = (alias: string, a: string, b: string) =>
  `INITCAP(LOWER(BTRIM(COALESCE(NULLIF(BTRIM(${alias}${a}), ''), NULLIF(BTRIM(${alias}${b}), '')))))`;
const CITY = place('p.', 'address_city', 'prasadam_city');
const STATE = place('p.', 'address_state', 'prasadam_state');
const PIN = `COALESCE(NULLIF(BTRIM(p.address_pincode), ''), NULLIF(BTRIM(p.prasadam_pincode), ''))`;
const AREA = `COALESCE(NULLIF(BTRIM(p.address_area), ''), NULLIF(BTRIM(p.prasadam_area), ''))`;

// People by place: how many in each state, and in each city. `placed` is how many people have a place saved.
router.get('/people/locations', async (_req, res) => {
  try {
    const [states, cities, totals] = await Promise.all([
      pool.query(`SELECT ${STATE} AS state, COUNT(*)::int AS count FROM live_people p WHERE ${STATE} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 100`),
      pool.query(`SELECT ${CITY} AS city, MAX(${STATE}) AS state, COUNT(*)::int AS count FROM live_people p WHERE ${CITY} IS NOT NULL GROUP BY 1 ORDER BY 3 DESC, 1 LIMIT 300`),
      pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ${CITY} IS NOT NULL OR ${STATE} IS NOT NULL OR ${PIN} IS NOT NULL)::int AS placed FROM live_people p`),
    ]);
    res.json({ states: states.rows, cities: cities.rows, total: totals.rows[0].total, placed: totals.rows[0].placed });
  } catch (err) {
    console.error('reports people/locations error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the places.' });
  }
});

// The people in one place (state and/or city), or whose place matches a typed word (city, state, area or pincode).
router.get('/people/by-location', async (req, res) => {
  try {
    const state = String(req.query.state ?? '').trim().slice(0, 80);
    const city = String(req.query.city ?? '').trim().slice(0, 80);
    const q = String(req.query.q ?? '').trim().slice(0, 80);
    const where: string[] = [];
    const vals: unknown[] = [];
    if (state) { vals.push(state); where.push(`LOWER(${STATE}) = LOWER($${vals.length})`); }
    if (city) { vals.push(city); where.push(`LOWER(${CITY}) = LOWER($${vals.length})`); }
    if (q) {
      vals.push(`%${q}%`);
      const n = `$${vals.length}`;
      where.push(`(${CITY} ILIKE ${n} OR ${STATE} ILIKE ${n} OR ${PIN} ILIKE ${n} OR ${AREA} ILIKE ${n})`);
    }
    if (!where.length) where.push(`(${CITY} IS NOT NULL OR ${STATE} IS NOT NULL OR ${PIN} IS NOT NULL)`);
    const rows = await pool.query(
      `SELECT p.id, p.name, p.phone, ${CITY} AS city, ${STATE} AS state, ${PIN} AS pincode, ${AREA} AS area,
              COALESCE((SELECT SUM(d.amount) FROM live_donations d WHERE d.person_id = p.id), 0)::float8 AS total_donated,
              (SELECT COUNT(*) FROM live_donations d WHERE d.person_id = p.id)::int AS donation_count
         FROM live_people p
        WHERE ${where.join(' AND ')}
        ORDER BY total_donated DESC, p.name
        LIMIT 500`,
      vals
    );
    res.json({ people: rows.rows, capped: rows.rows.length === 500 });
  } catch (err) {
    console.error('reports people/by-location error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the people.' });
  }
});

/* ------------------------------------------------- collections and donor insight */

// Dates are the temple's own (India) days. `from`/`to` are YYYY-MM-DD, both days included; the default is the last 30 days.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
function rangeOf(req: { query: Record<string, unknown> }): { from: string; to: string; days: number; prevFrom: string; prevTo: string } {
  const today = istToday();
  let to = DAY.test(String(req.query.to ?? '')) ? String(req.query.to) : today;
  if (to > today) to = today;
  let from = DAY.test(String(req.query.from ?? '')) ? String(req.query.from) : iso(new Date(Date.parse(to) - 29 * 86_400_000));
  if (from > to) from = to;
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const prevTo = iso(new Date(Date.parse(from) - 86_400_000));
  const prevFrom = iso(new Date(Date.parse(from) - days * 86_400_000));
  return { from, to, days, prevFrom, prevTo };
}
// The donation's time falls on a day in [a, b] (India time).
const IN_RANGE = (a: string, b: string, col = 'd.created_at') =>
  `${col} >= (${a}::date)::timestamp AT TIME ZONE 'Asia/Kolkata' AND ${col} < ((${b}::date) + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'`;
const CAMPAIGN = `COALESCE(NULLIF(BTRIM(d.utm_campaign), ''), NULLIF(BTRIM(d.campaign), ''), 'No campaign')`;

// Money in a period against the period before it, over time and by seva, site, mode and campaign.
router.get('/collections', async (req, res) => {
  try {
    const r = rangeOf(req);
    const grain = r.days > 92 ? 'month' : 'day';
    const win = IN_RANGE('$1', '$2');
    const one = (by: string) =>
      pool.query(
        `SELECT ${by} AS label, COALESCE(SUM(d.amount), 0)::float8 AS total, COUNT(*)::int AS count, COUNT(DISTINCT d.person_id)::int AS donors
           FROM live_donations d WHERE ${win} GROUP BY 1 ORDER BY 2 DESC LIMIT 40`,
        [r.from, r.to]
      );
    const sum = (a: string, b: string) =>
      pool.query(
        `SELECT COALESCE(SUM(d.amount), 0)::float8 AS total, COUNT(*)::int AS count, COUNT(DISTINCT d.person_id)::int AS donors
           FROM live_donations d WHERE ${IN_RANGE('$1', '$2')}`,
        [a, b]
      );
    const [now, prev, series, purpose, site, mode, campaign, kind] = await Promise.all([
      sum(r.from, r.to),
      sum(r.prevFrom, r.prevTo),
      pool.query(
        `SELECT date_trunc('${grain}', d.created_at AT TIME ZONE 'Asia/Kolkata')::date AS label, COALESCE(SUM(d.amount), 0)::float8 AS total, COUNT(*)::int AS count
           FROM live_donations d WHERE ${win} GROUP BY 1 ORDER BY 1`,
        [r.from, r.to]
      ),
      one(displayPurposeSql('d.purpose', 'd.source_page')),
      one(`COALESCE(NULLIF(BTRIM(d.source_site), ''), 'Other')`),
      one(`COALESCE(NULLIF(BTRIM(d.payment_mode), ''), 'Other')`),
      one(CAMPAIGN),
      one(`COALESCE(NULLIF(BTRIM(d.type), ''), 'one-time')`),
    ]);
    res.json({
      range: r,
      grain,
      now: now.rows[0],
      prev: prev.rows[0],
      series: series.rows,
      byPurpose: purpose.rows,
      bySite: site.rows,
      byMode: mode.rows,
      byCampaign: campaign.rows,
      byType: kind.rows,
    });
  } catch (err) {
    console.error('reports collections error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the collections.' });
  }
});

// Donors in a period: new (first ever gift falls in it) against returning, how gifts are sized, and how many have gone quiet.
router.get('/donors/insights', async (req, res) => {
  try {
    const r = rangeOf(req);
    const win = IN_RANGE('$1', '$2');
    const [people, bands, quiet] = await Promise.all([
      pool.query(
        `WITH f AS (SELECT person_id, MIN(created_at) AS first_at FROM live_donations GROUP BY 1),
              g AS (SELECT DISTINCT d.person_id FROM live_donations d WHERE ${win})
         SELECT COUNT(*)::int AS donors,
                COUNT(*) FILTER (WHERE ${IN_RANGE('$1', '$2', 'f.first_at')})::int AS new_donors
           FROM g JOIN f ON f.person_id = g.person_id`,
        [r.from, r.to]
      ),
      pool.query(
        `SELECT CASE WHEN d.amount < 500 THEN '1. Under Rs 500'
                     WHEN d.amount < 1500 THEN '2. Rs 500 - 1,499'
                     WHEN d.amount < 5000 THEN '3. Rs 1,500 - 4,999'
                     WHEN d.amount < 10000 THEN '4. Rs 5,000 - 9,999'
                     WHEN d.amount < 25000 THEN '5. Rs 10,000 - 24,999'
                     ELSE '6. Rs 25,000 and above' END AS label,
                COUNT(*)::int AS count, COALESCE(SUM(d.amount), 0)::float8 AS total
           FROM live_donations d WHERE ${win} GROUP BY 1 ORDER BY 1`,
        [r.from, r.to]
      ),
      pool.query(
        `WITH x AS (SELECT person_id, MAX(created_at) AS last_at, COUNT(*) AS n FROM live_donations GROUP BY 1)
         SELECT COUNT(*)::int AS donors,
                COUNT(*) FILTER (WHERE n >= 2)::int AS repeat_donors,
                COUNT(*) FILTER (WHERE last_at < NOW() - INTERVAL '3 months')::int AS quiet_3m,
                COUNT(*) FILTER (WHERE last_at < NOW() - INTERVAL '6 months')::int AS quiet_6m,
                COUNT(*) FILTER (WHERE last_at < NOW() - INTERVAL '12 months')::int AS quiet_12m
           FROM x`
      ),
    ]);
    const p = people.rows[0];
    res.json({
      range: r,
      donors: p.donors,
      new_donors: p.new_donors,
      returning_donors: p.donors - p.new_donors,
      bands: bands.rows.map((b) => ({ ...b, label: String(b.label).replace(/^\d\.\s*/, '') })),
      all_time: quiet.rows[0],
    });
  } catch (err) {
    console.error('reports donors/insights error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the donor report.' });
  }
});

const DONOR_ROW = `p.id, p.name, p.phone, ${CITY} AS city, ${STATE} AS state, x.gifts, x.total::float8 AS total, x.first_at, x.last_at, x.last_amount::float8 AS last_amount`;
const DONOR_FROM = `FROM live_people p
   JOIN (SELECT d.person_id, COUNT(*)::int AS gifts, SUM(d.amount) AS total, MIN(d.created_at) AS first_at, MAX(d.created_at) AS last_at,
                (ARRAY_AGG(d.amount ORDER BY d.created_at DESC))[1] AS last_amount
           FROM live_donations d GROUP BY d.person_id) x ON x.person_id = p.id`;

// Donors who gave before but not in the last N months, biggest givers first: who to call or message.
router.get('/donors/quiet', async (req, res) => {
  try {
    const months = [3, 6, 12, 24].includes(Number(req.query.months)) ? Number(req.query.months) : 6;
    const rows = await pool.query(
      `SELECT ${DONOR_ROW} ${DONOR_FROM}
        WHERE x.last_at < NOW() - make_interval(months => $1::int)
        ORDER BY x.total DESC, p.name LIMIT 500`,
      [months]
    );
    res.json({ months, donors: rows.rows, capped: rows.rows.length === 500 });
  } catch (err) {
    console.error('reports donors/quiet error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the donors.' });
  }
});

// Donors whose first ever gift is in the period: the ones to thank and welcome.
router.get('/donors/new', async (req, res) => {
  try {
    const r = rangeOf(req);
    const rows = await pool.query(
      `SELECT ${DONOR_ROW} ${DONOR_FROM}
        WHERE ${IN_RANGE('$1', '$2', 'x.first_at')}
        ORDER BY x.first_at DESC LIMIT 500`,
      [r.from, r.to]
    );
    res.json({ range: r, donors: rows.rows, capped: rows.rows.length === 500 });
  } catch (err) {
    console.error('reports donors/new error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the donors.' });
  }
});

// Seva booking stats
router.get('/seva/summary', async (_req, res) => {
  const result = await pool.query(`
    SELECT seva_type,
           SUM(CASE WHEN status = 'confirmed' THEN slots_booked ELSE 0 END) as booked,
           COUNT(CASE WHEN status = 'confirmed' THEN 1 END) as booking_count,
           COUNT(CASE WHEN status = 'cancelled' THEN 1 END) as cancelled_count
    FROM seva_bookings
    GROUP BY seva_type
  `);
  res.json(result.rows);
});

// Dashboard overview.
//
// One endpoint, many small aggregates, all issued in parallel - the dashboard
// is the first screen staff see, so it should be one round trip rather than a
// waterfall of a dozen requests.
//
// Postgres returns NUMERIC as a string to avoid float precision loss, so every
// money/count value is explicitly Number()-ed on the way out. Skipping that is
// how you end up with "₹12" + "₹5" rendering as "₹125" in the UI.
router.get('/dashboard', async (_req, res) => {
  const [
    people,
    giving,
    thisMonth,
    lastMonth,
    recurring,
    operations,
    monthlyTrend,
    byPurpose,
    topDonors,
    recentDonations,
    bySite,
    bySourcePage,
    groupTotals,
  ] = await Promise.all([
    pool.query(`
      SELECT COUNT(*) AS total,
             COUNT(*) FILTER (WHERE 'donor' = ANY(roles)) AS donors,
             COUNT(*) FILTER (WHERE created_at >= date_trunc('month', NOW())) AS new_this_month
      FROM live_people
    `),
    pool.query(`
      SELECT COALESCE(SUM(amount), 0) AS total,
             COUNT(*) AS count,
             COALESCE(AVG(amount), 0) AS avg_gift
      FROM live_donations
    `),
    pool.query(`
      SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
      FROM live_donations WHERE created_at >= date_trunc('month', NOW())
    `),
    pool.query(`
      SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
      FROM live_donations
      WHERE created_at >= date_trunc('month', NOW()) - INTERVAL '1 month'
        AND created_at <  date_trunc('month', NOW())
    `),
    // "Recurring / month" is the MONTHLY EQUIVALENT of the REALLY ACTIVE recurring donations only
    // (utils/subscriptionActive.ts): ones the site confirms and that have charged lately. A quarterly one
    // counts a third of its amount, a yearly one a twelfth. Pending, failed, lapsed and never-confirmed
    // ones are left out, so the tile is money actually coming in. Donors hidden as test donors are left
    // out, as in every other figure here (live_people) - and the Recurring screen uses the same rule.
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE ${REALLY_ACTIVE('s')}) AS active_count,
             COUNT(*) FILTER (WHERE ${REALLY_ACTIVE('s')} AND s.source_site = 'hkmv') AS hkmv_count,
             COALESCE(SUM(s.amount) FILTER (WHERE ${REALLY_ACTIVE('s')} AND s.source_site = 'hkmv' AND s.frequency = 'monthly'), 0) AS hkmv_value,
             COUNT(*) FILTER (WHERE ${REALLY_ACTIVE('s')} AND s.source_site = 'annadan') AS annadan_count,
             COALESCE(SUM(s.amount) FILTER (WHERE ${REALLY_ACTIVE('s')} AND s.source_site = 'annadan' AND s.frequency = 'monthly'), 0) AS annadan_value,
             COALESCE(SUM(CASE s.frequency
                            WHEN 'monthly'   THEN s.amount
                            WHEN 'quarterly' THEN s.amount / 3
                            WHEN 'yearly'    THEN s.amount / 12
                            ELSE 0 END) FILTER (WHERE ${REALLY_ACTIVE('s')}), 0) AS monthly_value,
             COUNT(*) FILTER (WHERE s.status = 'paused') AS paused_count
      FROM subscriptions s
      JOIN live_people p ON p.id = s.person_id
    `),
    pool.query(`
      SELECT
        (SELECT COUNT(*) FROM prasadam_deliveries pd JOIN people pp ON pp.id = pd.person_id WHERE pd.status IN ('pending', 'packed') AND (pp.hidden_at IS NULL OR pp.hidden_reason = '${DONATIONS_PAGE_REASON}') AND NOT EXISTS (SELECT 1 FROM donations hd WHERE hd.id = pd.donation_id AND hd.hidden_at IS NOT NULL AND hd.hidden_reason <> '${DONATIONS_PAGE_REASON}')) AS prasadam_pending,
        (SELECT COUNT(*) FROM live_donations WHERE receipt_generated = false) AS receipts_pending,
        (SELECT COUNT(*) FROM events WHERE date_end >= NOW()) AS upcoming_events,
        (SELECT COUNT(*) FROM triggers WHERE status = 'pending') AS pending_triggers
    `),
    // generate_series so months with no giving still appear as zero - a trend
    // chart that silently drops empty months misreads as "no gap".
    pool.query(`
      SELECT to_char(m.month, 'YYYY-MM') AS month,
             COALESCE(SUM(d.amount), 0) AS total,
             COUNT(d.id) AS count
      FROM generate_series(
             date_trunc('month', NOW()) - INTERVAL '11 months',
             date_trunc('month', NOW()),
             INTERVAL '1 month'
           ) AS m(month)
      LEFT JOIN live_donations d ON date_trunc('month', d.created_at) = m.month
      GROUP BY m.month
      ORDER BY m.month
    `),
    // Grouped case-insensitively: purposes synced from hkmsite2.0 are free-text
    // seva names, so "General" and "general" both occur and would otherwise
    // render as two identical-looking rows that don't add up. The UI title-cases
    // the lowered value back for display.
    // displayPurposeSql, not the raw column: "Donate any other Amount" is the
    // label on a free-amount input box, not a seva, and 584 donations carry it.
    // Grouped raw it forms one of the biggest slices of "where it goes" while
    // saying nothing; resolved to the page it came from, the slice is honest.
    pool.query(`
      SELECT lower(${displayPurposeSql('purpose', 'source_page')}) AS purpose,
             COALESCE(SUM(amount), 0) AS total,
             COUNT(*) AS count
      FROM live_donations
      GROUP BY lower(${displayPurposeSql('purpose', 'source_page')})
      ORDER BY total DESC LIMIT 8
    `),
    pool.query(`
      SELECT p.id, p.name, p.phone,
             SUM(d.amount) AS total, COUNT(d.id) AS count
      FROM live_people p JOIN live_donations d ON d.person_id = p.id
      GROUP BY p.id, p.name, p.phone ORDER BY total DESC LIMIT 8
    `),
    pool.query(`
      SELECT d.id, d.amount, d.purpose, d.created_at, d.receipt_number,
             d.source_site, d.source_page, d.campaign,
             ${displayPurposeSql('d.purpose', 'd.source_page')} AS display_purpose,
             p.id AS person_id, p.name AS donor_name, p.phone AS donor_phone
      FROM live_donations d JOIN live_people p ON d.person_id = p.id
      ORDER BY d.created_at DESC LIMIT 8
    `),
    // Totals per donation site - the main site and the annadan site are
    // reported separately because they're run and budgeted separately.
    pool.query(`
      SELECT source_site,
             COALESCE(SUM(amount), 0) AS total,
             COUNT(*) AS count,
             COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS this_month
      FROM live_donations
      GROUP BY source_site
      ORDER BY total DESC
    `),
    // Which page on which site produced the giving (/donate, /janmashtami,
    // /govardhan, ...). NULL means a donation recorded directly in DRM or synced
    // before attribution existed, so it's labelled rather than dropped.
    pool.query(`
      SELECT source_site,
             COALESCE(${CANON_PAGE}, '(not recorded)') AS source_page,
             COALESCE(SUM(amount), 0) AS total,
             COUNT(*) AS count,
             COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS this_month
      FROM live_donations
      GROUP BY source_site, COALESCE(${CANON_PAGE}, '(not recorded)')
      ORDER BY total DESC
      LIMIT 40
    `),
    // Bucket totals for the main site: the donations family, the donate seva
    // campaigns, and everything else. Grouped in SQL rather than summed in JS
    // so the figure on the dashboard is the database's own answer.
    pool.query(`
      SELECT ${PAGE_GROUP} AS grp,
             COALESCE(SUM(amount), 0) AS total,
             COUNT(*) AS count,
             COUNT(DISTINCT ${CANON_PAGE}) AS page_count,
             COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS this_month,
             COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW()) - INTERVAL '1 month'
                                            AND created_at <  date_trunc('month', NOW())), 0) AS last_month,
             MAX(created_at) AS last_gift_at
      FROM live_donations
      WHERE source_site = 'hkmv'
      GROUP BY ${PAGE_GROUP}
    `),
  ]);

  const pr = people.rows[0];
  const gr = giving.rows[0];
  const rr = recurring.rows[0];
  const or = operations.rows[0];

  res.json({
    people: {
      total: Number(pr.total),
      donors: Number(pr.donors),
      newThisMonth: Number(pr.new_this_month),
    },
    giving: {
      lifetimeTotal: Number(gr.total),
      lifetimeCount: Number(gr.count),
      avgGift: Number(gr.avg_gift),
      thisMonth: Number(thisMonth.rows[0].total),
      thisMonthCount: Number(thisMonth.rows[0].count),
      lastMonth: Number(lastMonth.rows[0].total),
    },
    recurring: {
      activeCount: Number(rr.active_count),
      monthlyValue: Number(rr.monthly_value),
      bySite: {
        hkmv: { count: Number(rr.hkmv_count), monthlyValue: Number(rr.hkmv_value) },
        annadan: { count: Number(rr.annadan_count), monthlyValue: Number(rr.annadan_value) },
      },
      pausedCount: Number(rr.paused_count),
    },
    operations: {
      prasadamPending: Number(or.prasadam_pending),
      receiptsPending: Number(or.receipts_pending),
      upcomingEvents: Number(or.upcoming_events),
      pendingTriggers: Number(or.pending_triggers),
    },
    monthlyTrend: monthlyTrend.rows.map((r) => ({
      month: r.month,
      total: Number(r.total),
      count: Number(r.count),
    })),
    byPurpose: byPurpose.rows.map((r) => ({
      purpose: r.purpose,
      total: Number(r.total),
      count: Number(r.count),
    })),
    topDonors: topDonors.rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      total: Number(r.total),
      count: Number(r.count),
    })),
    recentDonations: recentDonations.rows.map((r) => ({
      id: r.id,
      personId: r.person_id,
      donorName: r.donor_name,
      donorPhone: r.donor_phone,
      amount: Number(r.amount),
      purpose: r.display_purpose || r.purpose,
      createdAt: r.created_at,
      receiptNumber: r.receipt_number,
      sourceSite: r.source_site,
      sourcePage: r.source_page,
      campaign: r.campaign,
    })),
    bySite: bySite.rows.map((r) => ({
      site: r.source_site,
      total: Number(r.total),
      count: Number(r.count),
      thisMonth: Number(r.this_month),
    })),
    // Main-site giving split into its three buckets, always in the same order
    // and always all present - a bucket with nothing in it yet returns a zero
    // row rather than disappearing, so the dashboard never silently loses a
    // section. "unattributed" is included only when it actually has money in
    // it, because an empty "No page recorded" card is just noise.
    pageGroups: GROUP_ORDER.map((key) => {
      const row = groupTotals.rows.find((r) => r.grp === key);
      return {
        key,
        label: GROUP_LABELS[key],
        total: Number(row?.total ?? 0),
        count: Number(row?.count ?? 0),
        pageCount: Number(row?.page_count ?? 0),
        thisMonth: Number(row?.this_month ?? 0),
        lastMonth: Number(row?.last_month ?? 0),
        lastGiftAt: row?.last_gift_at ?? null,
      };
    }).filter((g) => g.key !== 'unattributed' || g.count > 0),
    bySourcePage: bySourcePage.rows.map((r) => ({
      site: r.source_site,
      sourcePage: r.source_page,
      total: Number(r.total),
      count: Number(r.count),
      thisMonth: Number(r.this_month),
    })),
  });
});

// Full page breakdown, one bucket at a time, for the "Donation pages" screen.
//
// Separate from /dashboard on purpose: the dashboard wants headline figures and
// should stay a single fast round trip, while this screen wants every page with
// its own numbers and is only loaded when someone asks for it.
//
// It also returns a reconciliation block. Classification bugs are the quiet
// kind - a page slips into the wrong bucket and every total still LOOKS
// plausible - so the endpoint states what the buckets add up to alongside what
// the site actually took, and the UI shows a warning if they ever disagree.
router.get('/pages', async (_req, res) => {
  const [pages, siteTotal] = await Promise.all([
    pool.query(`
      SELECT ${PAGE_GROUP} AS grp,
             COALESCE(${CANON_PAGE}, '(not recorded)') AS page,
             source_site,
             COALESCE(SUM(amount), 0) AS total,
             COUNT(*) AS count,
             COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS this_month,
             COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW()) - INTERVAL '1 month'
                                            AND created_at <  date_trunc('month', NOW())), 0) AS last_month,
             MIN(created_at) AS first_gift_at,
             MAX(created_at) AS last_gift_at
      FROM live_donations
      GROUP BY ${PAGE_GROUP}, COALESCE(${CANON_PAGE}, '(not recorded)'), source_site
      ORDER BY total DESC
    `),
    pool.query(`
      SELECT source_site, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
      FROM live_donations GROUP BY source_site
    `),
  ]);

  const rows = pages.rows.map((r) => ({
    group: r.grp as PageGroup,
    page: r.page as string,
    site: r.source_site as string,
    total: Number(r.total),
    count: Number(r.count),
    thisMonth: Number(r.this_month),
    lastMonth: Number(r.last_month),
    firstGiftAt: r.first_gift_at,
    lastGiftAt: r.last_gift_at,
  }));

  const hkmvRows = rows.filter((r) => r.site === 'hkmv');
  const hkmvSite = siteTotal.rows.find((r) => r.source_site === 'hkmv');
  const hkmvTotal = Number(hkmvSite?.total ?? 0);
  const bucketSum = hkmvRows.reduce((sum, r) => sum + r.total, 0);

  res.json({
    groups: GROUP_ORDER.map((key) => {
      const own = hkmvRows.filter((r) => r.group === key);
      return {
        key,
        label: GROUP_LABELS[key],
        total: own.reduce((s, r) => s + r.total, 0),
        count: own.reduce((s, r) => s + r.count, 0),
        thisMonth: own.reduce((s, r) => s + r.thisMonth, 0),
        lastMonth: own.reduce((s, r) => s + r.lastMonth, 0),
        pages: own,
      };
    }).filter((g) => g.key !== 'unattributed' || g.count > 0),
    otherSites: siteTotal.rows
      .filter((r) => r.source_site !== 'hkmv')
      .map((r) => ({
        site: r.source_site,
        total: Number(r.total),
        count: Number(r.count),
        pages: rows.filter((p) => p.site === r.source_site),
      })),
    reconciliation: {
      // These must be equal. If they are not, a row is being classified into a
      // bucket the UI does not render, and the page totals are understating.
      siteTotal: hkmvTotal,
      bucketSum,
      balanced: Math.abs(hkmvTotal - bucketSum) < 0.01,
    },
  });
});

export default router;
