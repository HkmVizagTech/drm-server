// The seva wall: donors to the three temple-building sevas - Mandir nirmana,
// Brick and Square foot - whose name goes on the wall once they have given
// Rs 1,500 or more in one donation, and the life of each brick from "to print"
// to "sent to the donor".
//
// WHO DOES WHAT
//   admin                    everything, and the only one who can add a record
//                            or set a priority
//   brick_printer            sees ONLY the "bricks to print" table, read-only, and
//                            uploads the picture of the printed brick - and can
//                            look at it and replace it until a caller starts on it.
//                            Never sees a phone number, an amount or a receipt.
//   caller (e.g. Manas)      sees the Seva wall table - bricks whose picture is
//                            uploaded - calls the donor, sends the picture on
//                            WhatsApp, and records both ("call answered", "sent"),
//                            or sends a bad picture back to the printer
//   accountant, coordinator  can look at everything, change nothing
//
// STATUS
//   to_print -> in_review (printer uploads) -> sent (finished)
//                  |  two marks on in_review, each its own fact:
//                  |    - "call answered"  (the donor was reached; with what they said)
//                  |    - "WhatsApp sent"  (the message and picture went out)
//                  |  finished = BOTH. A caller may message a donor and then not get
//                  |  them on the phone; the brick stays open, with "WhatsApp sent" and
//                  |  "did not answer" showing, until a later call is answered.
//                  \-> needs_reprint (sent back with a reason) -> in_review ...
//
// THE SEVA WALL TABLE ORDER (what a caller works through, top to bottom)
//   1. uploaded, not called, not sent     (longest waiting first)
//   2. called, picture not sent yet       (longest waiting first)
//   3. sent                               (most recent first)
// THE PRINT TABLE ORDER
//   sent-back bricks first, then high priority, then the oldest donation.
//
// THE LIST IS A QUERY, NOT A COPY. A donation that is one of these sevas, from
// the main site (or entered in DRM), of Rs 1,500 or more IS a row - nothing has
// to be added, and nothing is backfilled. seva_wall_items only holds what a
// donation cannot say (status, priority) and the records an admin adds by hand.
// A donation with no item row yet simply reads as "to print, medium".
//
// Annadan's own "brick seva" entries are not listed: the wall is HKM Vizag's.
//
// A brick has ONE picture. A new upload replaces the old one and the old file is
// deleted, so storage holds only pictures somebody will look at and the same
// picture is never kept twice. The record of what happened (uploaded, replaced,
// sent back and why) stays in seva_wall_events.

import bcrypt from 'bcryptjs';
import { Router, Request, Response, NextFunction } from 'express';
import { createHash, randomBytes, randomUUID } from 'crypto';
import pool from '../db/pool';
import { personalCode, withCampaign } from '../services/linkCredits';
import { authenticate } from '../middleware/auth';
import { isConfigured, putObject, getObject, deleteObject, publicUrl } from '../services/storage';
import { sendBrickToDevotee } from '../services/whatsappBrick';
import { ensureConversation, sendOutbound, sniffMime, windowOpen, chatTemplates, recordSentElsewhere } from '../services/whatsappChat';
import { notify } from '../services/notifications';
import { upsertLead, logCallForLead } from './crm';
import { fetchDonorSnapshot, isSiteConfigured, type SiteKey } from '../services/hkmvClient';
import { upsertDonorSnapshot } from '../services/hkmvSync';
import { DONATIONS_PAGE_REASON } from '../services/donationsPageRule';
import { requireFeature } from '../services/branchFeatures';
import type { UserRole } from '../types';

const router = Router();
router.use(authenticate);

export const WALL_MIN_AMOUNT = 1500;

/** Which wall seva a donation is, from its purpose and then the page it came from. */
export const WALL_KIND_SQL = `
  CASE
    WHEN d.purpose ~* 'brick'                         THEN 'brick'
    WHEN d.purpose ~* '(square|sq\\.? ?f|sqft)'       THEN 'square'
    WHEN d.purpose ~* 'mandir|mandhir'                THEN 'mandir'
    WHEN d.source_page ~* 'brick'                     THEN 'brick'
    WHEN d.source_page ~* '(sqft|square)'             THEN 'square'
    WHEN d.source_page ~* 'mandir'                    THEN 'mandir'
  END`;

const KINDS = ['brick', 'square', 'mandir'] as const;
/** What the Seva filter on the table offers: Golden brick is a brick whose seva was named so (it is not a kind of its own). */
const KIND_FILTERS = ['brick', 'golden', 'square', 'mandir'] as const;
const PRIORITIES = ['high', 'medium', 'low'] as const;
const VIEWS = ['contact', 'print', 'all'] as const;
type View = (typeof VIEWS)[number];

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const onTestDatabase = (): boolean =>
  /_test$/.test((process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '');

/** The address donors reach DRM at, for links sent to them. PUBLIC_APP_URL wins; otherwise the address of this request. */
function publicBase(req: Request): string {
  const fixed = (process.env.PUBLIC_APP_URL ?? '').replace(/\/+$/, '');
  if (fixed) return fixed;
  const proto = String(req.get('x-forwarded-proto') ?? req.protocol).split(',')[0];
  return `${proto}://${req.get('host')}`;
}

/* ------------------------------------------------------------------ roles */

const LOOK: UserRole[] = ['admin', 'accountant', 'volunteer_coordinator', 'caller', 'brick_printer'];
const MANAGE: UserRole[] = ['admin'];
const UPLOAD: UserRole[] = ['admin', 'brick_printer'];
const REVIEW: UserRole[] = ['admin', 'caller'];

function allow(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Your account cannot do that on the seva wall.' });
    }
    next();
  };
}

/** The statuses a list view shows. */
const VIEW_STATUSES: Record<View, string[] | null> = {
  all: null,
  print: ['to_print', 'needs_reprint'],
  contact: ['in_review', 'sent'],
};
const STAGES = ['due', 'to_call', 'called', 'failed', 'sent', 'uploaded'] as const;
/** A brick whose WhatsApp could not reach the donor and is still waiting for another way (see schema.sql). */
const WA_FAILED = `(w.status = 'in_review' AND w.whatsapp_failed_at IS NOT NULL AND w.whatsapp_sent_at IS NULL)`;

/** Which views a role may open, and which one it gets by default. */
function viewsFor(role: UserRole): { allowed: View[]; fallback: View } {
  if (role === 'brick_printer') return { allowed: ['print'], fallback: 'print' };
  if (role === 'caller') return { allowed: ['contact'], fallback: 'contact' };
  return { allowed: ['contact', 'print', 'all'], fallback: 'contact' };
}

/* -------------------------------------------------------------- the wall */

/**
 * Donations from before this day are not on the wall. The wall is for the current
 * campaign: September 2026 onwards. Older gifts are not deleted or changed - they
 * are simply not listed - and a link already sent to a donor keeps working (see
 * brickByToken). Change the day with SEVA_WALL_FROM (YYYY-MM-DD) without a release.
 */
const WALL_START_DEFAULT = '2026-09-01';
export function wallStart(): string {
  const v = process.env.SEVA_WALL_FROM ?? '';
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : WALL_START_DEFAULT;
}

/** Donations that qualify for the wall; `cut` false lists every such donation whatever its date. */
const derivedSql = (cut = true) => `
  SELECT d.id AS ref, i.id AS item_id, 'donation'::text AS origin,
         COALESCE(NULLIF(d.given_name, ''), p.name)  AS donor_name,
         NULLIF(d.sevak_name, '')                    AS honoree_name,
         p.phone                                     AS phone,
         d.amount::float8                            AS amount,
         d.receipt_number                            AS receipt_number,
         (${WALL_KIND_SQL})                          AS kind,
         d.created_at                                AS donated_at,
         COALESCE(i.priority, 'medium')::text        AS priority,
         COALESCE(i.status, 'to_print')::text        AS status,
         i.review_note, i.reviewed_at, i.called_at, i.called_by, i.sent_at, i.sent_by, i.share_token,
         COALESCE(i.call_attempts, 0) AS call_attempts, i.last_call_outcome, i.last_call_note, i.last_call_at, i.follow_up_on,
         i.whatsapp_sent_at, i.awaiting_reply_at, i.created_by, i.whatsapp_failed_at, i.whatsapp_failed_note, i.crate,
         (d.purpose ~* 'gold(en)?[ -]*brick') AS golden,
         d.created_at                                AS added_at
    FROM donations d
    JOIN people p ON p.id = d.person_id
    LEFT JOIN seva_wall_items i ON i.donation_id = d.id
   WHERE d.amount >= ${WALL_MIN_AMOUNT}
     -- The wall shows /donations gifts even though the rest of DRM hides them (donationsPageRule.ts);
     -- anything hidden by hand stays off it, as it was with the live views.
     AND (d.hidden_at IS NULL OR d.hidden_reason = '${DONATIONS_PAGE_REASON}')
     AND (p.hidden_at IS NULL OR p.hidden_reason = '${DONATIONS_PAGE_REASON}')
     AND COALESCE(d.source_site, 'hkmv') <> 'annadan'
     AND (${WALL_KIND_SQL}) IS NOT NULL
     ${cut ? `AND d.created_at >= '${wallStart()}'::date` : ''}`;

const MANUAL = `
  SELECT i.id AS ref, i.id AS item_id, 'manual'::text AS origin,
         i.donor_name, i.honoree_name, i.phone, i.amount::float8, i.receipt_number,
         i.kind::text, COALESCE(i.donated_on::timestamptz, i.created_at),
         i.priority::text, i.status::text, i.review_note, i.reviewed_at, i.called_at, i.called_by, i.sent_at, i.sent_by, i.share_token,
         i.call_attempts, i.last_call_outcome, i.last_call_note, i.last_call_at, i.follow_up_on,
         i.whatsapp_sent_at, i.awaiting_reply_at, i.created_by, i.whatsapp_failed_at, i.whatsapp_failed_note, i.crate,
         false AS golden,
         i.created_at AS added_at
    FROM seva_wall_items i
   WHERE i.donation_id IS NULL`;

/** The wall's rows. `cut` false ignores the start day - only for what must work for any brick ever shared. */
export const wallSql = (cut = true) => `(${derivedSql(cut)} UNION ALL ${MANUAL}) w`;

const PICTURE = `
  LEFT JOIN LATERAL (
    SELECT sp.id, sp.r2_key, sp.uploaded_at
      FROM seva_wall_pictures sp
     WHERE sp.item_id = w.item_id AND sp.state = 'current'
     ORDER BY sp.uploaded_at DESC LIMIT 1
  ) pic ON TRUE`;

// How many messages are on a brick (the reason it was sent back, and what was
// said after) and who spoke last, so a table can say "new reply". Also the
// picture that was sent back, which the printer needs to see while it is redone.
const THREAD = `
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS n,
           (SELECT u2.role FROM seva_wall_events e2 LEFT JOIN users u2 ON u2.id = e2.by_user
             WHERE e2.item_id = w.item_id AND e2.action IN ('sent_back', 'message')
             ORDER BY e2.at DESC, e2.id DESC LIMIT 1) AS last_by_role
      FROM seva_wall_events e
     WHERE e.item_id = w.item_id AND e.action IN ('sent_back', 'message')
  ) msg ON TRUE
  LEFT JOIN LATERAL (
    SELECT sp.id
      FROM seva_wall_pictures sp
     WHERE sp.item_id = w.item_id AND sp.state = 'sent_back'
     ORDER BY sp.uploaded_at DESC LIMIT 1
  ) prev ON TRUE`;

const PRIORITY_RANK = `CASE w.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END`;

/** What a brick printer is allowed to know about a row. No contact, money or receipt. */
function forPrinter(row: Record<string, unknown>) {
  const { ref, donor_name, honoree_name, kind, golden, added_at, donated_at, priority, status, review_note, reviewed_at, has_image, uploaded_at,
    has_previous_image, message_count, last_message_role, awaiting_reply, crate } = row;
  return { ref, donor_name, honoree_name, kind, golden, added_at, donated_at, priority, status, review_note, reviewed_at, has_image, uploaded_at,
    has_previous_image, message_count, last_message_role, awaiting_reply, crate };
}

// The devotees an admin can file a brick under (the active list), for the "Added by" choice.
router.get('/devotee-options', allow(...MANAGE), async (_req, res) => {
  try {
    const r = await pool.query(`SELECT id, name, phone FROM devotees WHERE active ORDER BY name LIMIT 2000`);
    res.json({ devotees: r.rows });
  } catch (err) {
    console.error('seva-wall devotee-options error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the devotees.' });
  }
});

// Change who a hand-added brick is filed under: a devotee (it reads "Added by <devotee>" and shows in their portal),
// or nobody (back to the admin). Not for a brick that came from a donation - those belong to the donor.
router.post('/:ref/devotee', allow(...MANAGE), async (req, res) => {
  try {
    const ref = String(req.params.ref);
    if (!UUID_RE.test(ref)) return res.status(404).json({ error: 'Record not found.' });
    const row = (await pool.query(`SELECT id FROM seva_wall_items WHERE id = $1 AND donation_id IS NULL`, [ref])).rows[0];
    if (!row) return res.status(409).json({ error: 'Only a brick added by hand can be filed under a devotee.' });
    const dv = await devoteeAccount(req.body?.devotee_id);
    if (dv.error) return res.status(400).json({ error: dv.error });
    // The devotee was never sent this brick's picture by WhatsApp (if it is approved, they see it in their table).
    await pool.query(`UPDATE seva_wall_items SET created_by = $2, devotee_notified_at = NULL, updated_at = NOW() WHERE id = $1`, [row.id, dv.userId ?? req.user?.userId ?? null]);
    res.json({ ok: true });
  } catch (err) {
    console.error('seva-wall devotee error:', (err as Error).message);
    res.status(500).json({ error: 'Could not change the devotee.' });
  }
});

router.get('/', allow(...LOOK), async (req, res) => {
  const role = req.user!.role;
  const { allowed, fallback } = viewsFor(role);
  const asked = String(req.query.view ?? '') as View;
  const view: View = allowed.includes(asked) ? asked : fallback;

  const kind = (KIND_FILTERS as readonly string[]).includes(String(req.query.kind)) ? String(req.query.kind) : null;
  // Newest or oldest first by the day the record was added; blank keeps each table's own working order.
  const sort = req.query.sort === 'new' ? 'DESC' : req.query.sort === 'old' ? 'ASC' : null;
  const priority = (PRIORITIES as readonly string[]).includes(String(req.query.priority))
    ? String(req.query.priority)
    : null;
  const stage = (STAGES as readonly string[]).includes(String(req.query.stage)) ? String(req.query.stage) : null;
  const search = String(req.query.search ?? '').trim();
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));

  const where: string[] = [];
  const values: unknown[] = [];

  // Which statuses this role may see at all, then which the view picks from those.
  // A printer also sees what they uploaded and nobody has started on yet, so they
  // can look at it and replace it; once a caller has called, it is locked.
  const roleStatuses =
    role === 'brick_printer'
      ? ['to_print', 'needs_reprint', 'in_review']
      : role === 'caller'
      ? ['in_review', 'sent']
      : null;
  const uploadedTab = view === 'print' && stage === 'uploaded';
  const viewStatuses = uploadedTab ? ['in_review'] : VIEW_STATUSES[view];
  const statuses = roleStatuses && viewStatuses ? viewStatuses.filter((s) => roleStatuses.includes(s)) : viewStatuses ?? roleStatuses;
  if (statuses) {
    values.push(statuses);
    // On the callers' table, a brick the printer has a question about is there too,
    // whatever its status: somebody has to answer before the printer can go on.
    const withQuestions = view === 'contact' && !stage && role !== 'brick_printer';
    where.push(
      withQuestions
        ? `(w.status = ANY($${values.length}::text[]) OR w.awaiting_reply_at IS NOT NULL)`
        : `w.status = ANY($${values.length}::text[])`
    );
  }
  if (stage === 'due') where.push(`w.status = 'in_review' AND w.follow_up_on <= CURRENT_DATE`);
  // "Not reached yet" and "Called - not sent" leave out a brick whose WhatsApp failed: it has its own tab.
  if (stage === 'to_call') where.push(`w.status = 'in_review' AND w.called_at IS NULL AND NOT ${WA_FAILED}`);
  // The printer's "Uploaded" is about the picture, not WhatsApp: a failed WhatsApp does not take it off their list.
  if (uploadedTab) where.push(`w.status = 'in_review' AND w.called_at IS NULL`);
  if (stage === 'called') where.push(`w.status = 'in_review' AND w.called_at IS NOT NULL AND NOT ${WA_FAILED}`);
  if (stage === 'failed') where.push(WA_FAILED);
  if (stage === 'sent') where.push(`w.status = 'sent'`);
  // The filters on screen other than the tab (seva, priority, devotee, picture uploaded, search). Used for
  // the list AND the tab counts, so a count is what that tab shows with these filters ("Uploaded yesterday"
  // -> Uploaded 64); with no filter the counts are the whole wall.
  const devoteeAsked = String(req.query.devotee ?? '');
  const isDay = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const upFrom = isDay(req.query.uploaded_from);
  const upTo = isDay(req.query.uploaded_to);
  // The day the donation was made (the brick's own date), as IST calendar days.
  const doFrom = isDay(req.query.donated_from);
  const doTo = isDay(req.query.donated_to);
  // The day the record was added to DRM (the date shown on each row).
  const adFrom = isDay(req.query.added_from);
  const adTo = isDay(req.query.added_to);
  const screenFilters = (vals: unknown[]): string[] => {
    const w2: string[] = [];
    if (kind === 'golden') w2.push(`(w.kind = 'brick' AND w.golden)`);
    else if (kind === 'brick') w2.push(`(w.kind = 'brick' AND NOT w.golden)`);
    else if (kind) {
      vals.push(kind);
      w2.push(`w.kind = $${vals.length}`);
    }
    if (priority) {
      vals.push(priority);
      w2.push(`w.priority = $${vals.length}`);
    }
    // Only the bricks devotees added: all of them ("any"), or one devotee's. For the people who review them.
    if (devoteeAsked) {
      if (UUID_RE.test(devoteeAsked)) {
        vals.push(devoteeAsked);
        w2.push(`w.created_by = $${vals.length}::uuid`);
      } else {
        w2.push(`w.created_by IN (SELECT id FROM users WHERE role = 'devotee')`);
      }
    }
    // When the brick's picture was uploaded (its current one), as IST calendar days: "what did the printer
    // upload yesterday". Only real dates are taken; one end alone is fine.
    if (upFrom || upTo) {
      vals.push(upFrom ?? '1970-01-01', upTo ?? '9999-12-31');
      w2.push(`EXISTS (SELECT 1 FROM seva_wall_pictures upl
                           WHERE upl.item_id = w.item_id AND upl.state = 'current'
                             AND (upl.uploaded_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $${vals.length - 1}::date AND $${vals.length}::date)`);
    }
    if (doFrom || doTo) {
      vals.push(doFrom ?? '1970-01-01', doTo ?? '9999-12-31');
      w2.push(`(w.donated_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $${vals.length - 1}::date AND $${vals.length}::date`);
    }
    if (adFrom || adTo) {
      vals.push(adFrom ?? '1970-01-01', adTo ?? '9999-12-31');
      w2.push(`(w.added_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $${vals.length - 1}::date AND $${vals.length}::date`);
    }
    if (search && role !== 'brick_printer') {
      vals.push(`%${search}%`);
      const n = vals.length;
      w2.push(`(w.donor_name ILIKE $${n} OR w.honoree_name ILIKE $${n} OR w.phone ILIKE $${n} OR w.receipt_number ILIKE $${n} OR w.crate ILIKE $${n})`);
    } else if (search) {
      // A printer searches by name only: the phone and receipt are not theirs to see.
      vals.push(`%${search}%`);
      const n = vals.length;
      w2.push(`(w.donor_name ILIKE $${n} OR w.honoree_name ILIKE $${n} OR w.crate ILIKE $${n})`);
    }
    return w2;
  };
  where.push(...screenFilters(values));
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // The print list is the printer's work queue. A brick a reviewer sent back comes
  // first - somebody is waiting on it and it has already been done once - then
  // the most urgent, and within the same urgency the OLDEST donation first, so a
  // brick promised a month ago never sits behind one that came in this morning.
  //
  // The Seva wall table is what a caller works through top to bottom:
  //   1. untouched: not called and no WhatsApp sent yet (a "did not answer" stays here)
  //   2. WhatsApp sent but the donor not reached yet
  //   3. donor reached, WhatsApp still to be sent
  //   4. done
  // Longest waiting first inside each. A "call again on" day does NOT move a brick
  // up the table - the reminder arrives in the notification bell instead.
  const order =
    sort
      ? uploadedTab
        ? `pic.uploaded_at ${sort} NULLS LAST, w.ref`
        : `w.added_at ${sort}, w.ref`
      : uploadedTab
      ? `pic.uploaded_at DESC NULLS LAST, w.ref`
      : view === 'print'
      ? `(w.status = 'needs_reprint') DESC, ${PRIORITY_RANK}, w.donated_at ASC, w.ref`
      : view === 'contact'
      ? `(w.awaiting_reply_at IS NOT NULL) DESC,
         CASE
           WHEN w.status = 'sent' THEN 4
           WHEN w.called_at IS NULL AND w.whatsapp_sent_at IS NULL THEN 1
           WHEN w.called_at IS NULL THEN 2
           ELSE 3
         END,
         CASE WHEN w.status <> 'sent' THEN pic.uploaded_at END ASC NULLS LAST,
         w.sent_at DESC NULLS LAST, w.ref`
      : `w.donated_at DESC, w.ref`;

  try {
    const [rows, count, tally] = await Promise.all([
      pool.query(
        `SELECT w.*, pic.id AS picture_id, pic.r2_key, pic.uploaded_at AS picture_at,
                prev.id AS previous_picture_id, COALESCE(msg.n, 0) AS message_count, msg.last_by_role AS last_message_role,
                su.name AS sent_by_name, cu.name AS called_by_name, dv.name AS devotee_name
           FROM ${wallSql()} ${PICTURE} ${THREAD}
           LEFT JOIN users su ON su.id = w.sent_by
           LEFT JOIN users cu ON cu.id = w.called_by
           LEFT JOIN users dv ON dv.id = w.created_by AND dv.role = 'devotee'
           ${clause}
          ORDER BY ${devoteeAsked ? `(w.status = 'sent') ASC, ` : ''}${order}
          LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
        values
      ),
      pool.query(`SELECT COUNT(*)::int AS n FROM ${wallSql()} ${clause}`, values),
      // Counts per tab: every filter on screen except the tab itself, so each number is what that tab shows.
      (() => {
        const tv: unknown[] = [];
        const tw = screenFilters(tv);
        return pool.query(
          `SELECT w.status, (w.called_at IS NOT NULL) AS called, ${WA_FAILED} AS failed, COUNT(*)::int AS n,
                  COUNT(*) FILTER (WHERE w.awaiting_reply_at IS NOT NULL)::int AS asked,
                  COUNT(*) FILTER (WHERE w.follow_up_on <= CURRENT_DATE)::int AS due
             FROM ${wallSql()} ${tw.length ? `WHERE ${tw.join(' AND ')}` : ''} GROUP BY 1, 2, 3`,
          tv
        );
      })(),
    ]);

    const baseUrl = publicBase(req);
    // The devotees who have added bricks, for the "Added by" filter (the printer's too).
    const devotees = (
      await pool.query(
        `SELECT DISTINCT u.id, u.name FROM seva_wall_items i JOIN users u ON u.id = i.created_by AND u.role = 'devotee' ORDER BY u.name`
      )
    ).rows;
    let uncalled = 0; // in review and not called yet, whatever happened to its WhatsApp: the printer's "Uploaded"
    const counts: Record<string, number> = { to_print: 0, needs_reprint: 0, to_call: 0, called: 0, failed: 0, sent: 0, due: 0, questions: 0 };
    for (const r of tally.rows) {
      counts.questions += r.asked;
      if (r.status === 'in_review') {
        counts[r.failed ? 'failed' : r.called ? 'called' : 'to_call'] += r.n;
        if (!r.called) uncalled += r.n;
        counts.due += r.due;
      } else counts[r.status] += r.n;
    }

    const shaped = rows.rows.map((r) => {
      const { r2_key, picture_id, picture_at, previous_picture_id, item_id: _item, share_token, created_by: _by, ...row } = r;
      void _item;
      void _by;
      const full = {
        ...row,
        has_image: !!picture_id,
        has_previous_image: !!previous_picture_id,
        awaiting_reply: !!row.awaiting_reply_at,
        uploaded_at: picture_at ?? null,
        // The link the donor opens from the WhatsApp message. WhatsApp builds a
        // preview card (the brick picture and a title) from this page, which is
        // how a plain wa.me link can show a picture at all. Only while there is a
        // current picture: a brick sent back has nothing to show.
        share_url: picture_id && share_token ? `${baseUrl}/b/${share_token}` : null,
        // The picture's own address in Cloudflare, when it is stored there and the
        // bucket is public. This is what the WhatsApp message carries: just the
        // image, not a DRM address. share_url is the fallback for a picture that is
        // only in the database.
        image_url: picture_id && r2_key ? publicUrl(r2_key) : null,
      };
      return role === 'brick_printer' ? forPrinter(full) : full;
    });

    const total = count.rows[0].n as number;
    res.json({
      role,
      view,
      views: allowed,
      rows: shaped,
      devotees,
      total,
      page,
      limit,
      total_pages: Math.max(1, Math.ceil(total / limit)),
      min_amount: WALL_MIN_AMOUNT,
      counts:
        role === 'brick_printer'
          ? { to_print: counts.to_print, needs_reprint: counts.needs_reprint, uploaded: uncalled }
          : role === 'caller'
          ? { to_call: counts.to_call, called: counts.called, failed: counts.failed, sent: counts.sent, due: counts.due, questions: counts.questions }
          : counts,
    });
  } catch (err) {
    console.error('seva-wall list error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the seva wall.' });
  }
});

/* -------------------------------------------------------------- add a record */

// A hand-entered record: a donation DRM never saw (cash at the temple, a receipt
// book). It joins the wall and the print queue, and touches nothing else - no
// donation, no receipt, no total. The receipt number is optional for now; when it
// is given and already belongs to a donation in DRM, the record is refused so one
// gift cannot be on the wall twice. One record by hand, or many from a sheet.

export interface NewRecord {
  donor_name: string;
  honoree_name: string;
  phone: string;
  amount: number;
  receipt_number: string;
  kind: string;
  priority: string;
  donated_on: string;
}

/** What a column heading may be called in a sheet, after lower-casing and dropping punctuation. */
const HEADINGS: Record<keyof NewRecord, string[]> = {
  donor_name: ['donorname', 'donor', 'name', 'devoteename', 'nameonreceipt', 'fullname'],
  honoree_name: ['honoreename', 'honoree', 'onthenameof', 'inthenameof', 'nametoprint', 'sevakname'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'mobileno', 'contact', 'whatsapp'],
  amount: ['amount', 'amountdonated', 'donation', 'donationamount', 'amountrs', 'rs', 'rupees'],
  receipt_number: ['receiptno', 'receiptnumber', 'receipt', 'donationreceiptno', 'receiptid'],
  kind: ['seva', 'sevatype', 'kind', 'type', 'category', 'sevaname'],
  priority: ['priority'],
  donated_on: ['date', 'donationdate', 'donatedon', 'paiddate', 'dateofdonation'],
};
// The seva column is optional: a record with none is a brick.
const REQUIRED_COLUMNS: (keyof NewRecord)[] = ['donor_name', 'phone', 'amount'];
const COLUMN_LABEL: Record<keyof NewRecord, string> = {
  donor_name: 'Donor name', honoree_name: 'Name to print', phone: 'Phone', amount: 'Amount',
  receipt_number: 'Receipt no.', kind: 'Seva', priority: 'Priority', donated_on: 'Date',
};

const squash = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function kindOf(text: string): string {
  const t = text.toLowerCase();
  if (/brick/.test(t)) return 'brick';
  if (/square|sq\.? ?f|sqft/.test(t)) return 'square';
  if (/mandir|mandhir/.test(t)) return 'mandir';
  return '';
}

function priorityOf(text: string): string {
  const t = text.trim().toLowerCase();
  if (['high', 'h', '1', 'urgent'].includes(t)) return 'high';
  if (['low', 'l', '3'].includes(t)) return 'low';
  return 'medium'; // blank, "medium", or anything not recognised
}

function dateOf(text: string): string | null {
  const t = text.trim();
  if (!t) return '';
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (!m) {
    const d = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/.exec(t);
    if (d) m = [d[0], d[3], d[2].padStart(2, '0'), d[1].padStart(2, '0')] as unknown as RegExpExecArray;
  }
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** Clean one record's raw values, or say what is wrong with it. */
export function cleanRecord(raw: Partial<Record<keyof NewRecord, unknown>>): { record?: NewRecord; error?: string } {
  const problems: string[] = [];
  const donor = String(raw.donor_name ?? '').trim();
  const phone = String(raw.phone ?? '').replace(/\D/g, '').slice(-10);
  const amount = Number(String(raw.amount ?? '').replace(/[^0-9.]/g, ''));
  const kind = kindOf(String(raw.kind ?? ''));
  const date = dateOf(String(raw.donated_on ?? ''));
  if (!donor) problems.push('no donor name');
  if (phone.length !== 10) problems.push('phone is not 10 digits');
  if (!Number.isFinite(amount) || amount < WALL_MIN_AMOUNT) problems.push(`amount is below ${WALL_MIN_AMOUNT}`);
  if (!kind) problems.push('seva is not Brick, Square foot or Mandir');
  if (date === null) problems.push('date is not valid (use DD/MM/YYYY)');
  if (problems.length) return { error: problems.join(', ') };
  return {
    record: {
      donor_name: donor,
      honoree_name: String(raw.honoree_name ?? '').trim(),
      phone,
      amount,
      receipt_number: String(raw.receipt_number ?? '').trim(),
      kind,
      priority: priorityOf(String(raw.priority ?? '')),
      donated_on: date ?? '',
    },
  };
}

type Db = { query: (sql: string, values?: unknown[]) => Promise<{ rowCount: number | null; rows: any[] }> };

/** Why this record should not be added again, or null if it is new. */
export async function duplicateOf(q: Db, r: NewRecord, opts: { againstDonations: boolean }): Promise<string | null> {
  if (r.receipt_number) {
    const hit = await q.query(
      `SELECT 1 FROM donations WHERE lower(btrim(receipt_number)) = lower($1)
       UNION ALL
       SELECT 1 FROM seva_wall_items WHERE donation_id IS NULL AND lower(receipt_number) = lower($1)`,
      [r.receipt_number]
    );
    if (hit.rowCount) return 'that receipt number is already in DRM';
  }
  const same = await q.query(
    `SELECT 1 FROM seva_wall_items
      WHERE donation_id IS NULL AND lower(donor_name) = lower($1) AND phone = $2 AND amount = $3 AND kind = $4
        AND donated_on IS NOT DISTINCT FROM NULLIF($5, '')::date
        AND lower(COALESCE(honoree_name, '')) = lower($6)`,
    [r.donor_name, r.phone, r.amount, r.kind, r.donated_on, r.honoree_name]
  );
  if (same.rowCount) return 'the same record was already added';
  if (opts.againstDonations) {
    // A donation DRM already has, for the same phone, amount and seva, is almost
    // certainly this one: it is on the wall already.
    const onWall = await q.query(
      `SELECT 1 FROM (${derivedSql(false)}) w WHERE w.phone = $1 AND w.amount = $2 AND w.kind = $3 LIMIT 1`,
      [r.phone, r.amount, r.kind]
    );
    if (onWall.rowCount) return 'a donation with this phone, amount and seva is already on the wall';
  }
  return null;
}

/**
 * A receipt a devotee raised for a brick, square-foot or mandir seva goes on the wall too, under that
 * devotee - so it shows in Bricks to print and in their own portal, like one the office added.
 * The name to print is the receipt's "on the name of", else the donor's. Safe to repeat: a receipt
 * already on the wall (or already a donation in DRM) is left alone. Never throws: the receipt is
 * already numbered by DCC. Returns what happened, for the backfill's report.
 */
export async function fileReceiptOnWall(
  r: { owner_id: string; seva_name: string | null; donor_name: string; donor_mobile: string; on_name_of: string | null;
       amount: number | string; paid_on: string | Date | null },
  receiptNumber: string
): Promise<'added' | 'not_wall' | 'duplicate' | 'error'> {
  try {
    const kind = kindOf(r.seva_name ?? '');
    if (!kind) return 'not_wall';
    const paid = r.paid_on instanceof Date ? r.paid_on.toISOString().slice(0, 10) : String(r.paid_on ?? '').slice(0, 10);
    const cleaned = cleanRecord({
      donor_name: r.donor_name,
      honoree_name: (r.on_name_of ?? '').trim() || r.donor_name,
      phone: r.donor_mobile,
      amount: r.amount,
      receipt_number: receiptNumber,
      kind,
      priority: 'medium',
      donated_on: paid,
    });
    if (!cleaned.record) return 'not_wall';
    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      if (await duplicateOf(conn, cleaned.record, { againstDonations: false })) {
        await conn.query('ROLLBACK');
        return 'duplicate';
      }
      const ref = await insertRecord(conn, cleaned.record, r.owner_id);
      await logEvent(conn, ref, 'devotee_receipt', undefined, `From the devotee's receipt ${receiptNumber}`);
      await conn.query('COMMIT');
      return 'added';
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code === '23505') return 'duplicate';
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) {
    console.error('sevaWall.fileReceiptOnWall failed (non-fatal):', (e as Error).message);
    return 'error';
  }
}

/** The sign-in account of a devotee chosen by an admin, so a brick can be filed under them ("Added by", and in
    their own portal, which lists the bricks whose created_by is their account). A devotee who has not signed in yet
    has no account: it is made here, exactly as the first WhatsApp sign-in would make it, and that sign-in reuses it.
    Null when none was chosen; an error text when the choice is not a devotee on the active list. */
export async function devoteeAccount(devoteeId: unknown): Promise<{ userId: string | null; error?: string }> {
  const id = String(devoteeId ?? '').trim();
  if (!id) return { userId: null };
  if (!UUID_RE.test(id)) return { userId: null, error: 'Choose a devotee from the list.' };
  const dev = (await pool.query(`SELECT id, name, phone, user_id FROM devotees WHERE id = $1 AND active`, [id])).rows[0];
  if (!dev) return { userId: null, error: 'That devotee is not on the active list.' };
  if (dev.user_id) return { userId: String(dev.user_id) };
  const email = `devotee-${dev.phone}@devotee.drm.local`;
  const made = await pool.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, 'devotee')
     ON CONFLICT (email) DO UPDATE SET email = users.email RETURNING id`,
    [dev.name, email, await bcrypt.hash(randomBytes(32).toString('hex'), 8)]
  );
  const userId = String(made.rows[0].id);
  await pool.query(`UPDATE devotees SET user_id = $2, updated_at = NOW() WHERE id = $1 AND user_id IS NULL`, [dev.id, userId]);
  return { userId };
}

export async function insertRecord(q: Db, r: NewRecord, userId: string | null) {
  const res = await q.query(
    `INSERT INTO seva_wall_items
       (donor_name, honoree_name, phone, amount, receipt_number, kind, donated_on, priority, created_by)
     VALUES ($1, NULLIF($2, ''), $3, $4, NULLIF($5, ''), $6, NULLIF($7, '')::date, $8, $9)
     RETURNING id`,
    [r.donor_name, r.honoree_name, r.phone, r.amount, r.receipt_number, r.kind, r.donated_on, r.priority, userId]
  );
  return res.rows[0].id as string;
}

/** One brick is WALL_MIN_AMOUNT; a donor can give for several, each with its own name to print. */
const MAX_NAMES = 100;
export function namesAllowed(amount: number): number {
  return Math.max(1, Math.min(MAX_NAMES, Math.floor(amount / WALL_MIN_AMOUNT)));
}

/** The names in one cell of a sheet: several are separated by ; or a new line. */
export function namesFromCell(text: unknown): string[] {
  const parts = String(text ?? '').split(/[;\n]+/).map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : [''];
}

/** One record per name, sharing the amount out evenly so the total stays what was donated. The receipt number
    (if any) goes on the first, since a receipt number can only belong to one record. */
function splitRecord(base: NewRecord, names: string[]): NewRecord[] {
  const n = Math.max(1, names.length);
  const cents = Math.round(base.amount * 100);
  const share = Math.floor(cents / n);
  return Array.from({ length: n }, (_, i) => ({
    ...base,
    honoree_name: names[i] ?? '',
    amount: (i === 0 ? cents - share * (n - 1) : share) / 100,
    receipt_number: i === 0 ? base.receipt_number : '',
  }));
}

/** The names sent with a record: `honoree_names` (a list), or the single `honoree_name` of older callers. */
function namesOf(b: Record<string, unknown>): string[] {
  const list = Array.isArray(b.honoree_names) ? b.honoree_names : [b.honoree_name ?? ''];
  return list.map((x) => String(x ?? '').trim());
}

/** Add one record - or, when the donor gave for several bricks, one record per name, in a single go: all or none.
    The amount is shared out evenly so the wall's total stays what was donated. The receipt number (if any) goes on
    the first record, since a receipt number can only belong to one. */
async function addRecords(req: Request, res: Response, opts: { namesRequired: boolean; label: string }) {
  const b = req.body ?? {};
  const names = namesOf(b);
  // The add forms no longer ask for the seva: a record added by hand is a brick unless one is given.
  const cleaned = cleanRecord({ ...b, kind: b.kind || 'brick', priority: PRIORITIES.includes(String(b.priority) as never) ? b.priority : 'medium' });
  if (!cleaned.record) {
    const text = cleaned.error!;
    return res.status(400).json({ error: text[0].toUpperCase() + text.slice(1) + '.' });
  }
  const base = cleaned.record;
  const allowed = namesAllowed(base.amount);
  if (names.length > allowed) {
    return res.status(400).json({ error: `Rs ${base.amount} is enough for ${allowed} name${allowed > 1 ? 's' : ''} (Rs ${WALL_MIN_AMOUNT} each). Remove ${names.length - allowed} or raise the amount.` });
  }
  if (names.length > 1 && names.some((n) => !n)) return res.status(400).json({ error: 'Enter every name to print, or remove the empty one.' });
  if (opts.namesRequired && !names[0]) return res.status(400).json({ error: "Enter the name to print on the brick." });

  const records = splitRecord(base, names);

  // An admin can file the brick under a devotee: it then reads "Added by <devotee>" and is in their portal.
  let owner: string | null = req.user?.userId ?? null;
  if (opts.label === 'admin' && b.devotee_id) {
    const dv = await devoteeAccount(b.devotee_id);
    if (dv.error) return res.status(400).json({ error: dv.error });
    owner = dv.userId;
  }

  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    for (const r of records) {
      const why = await duplicateOf(conn, r, { againstDonations: false });
      if (why) {
        await conn.query('ROLLBACK');
        return res.status(409).json({ error: why[0].toUpperCase() + why.slice(1) + '.' });
      }
    }
    const refs: string[] = [];
    for (const r of records) refs.push(await insertRecord(conn, r, owner));
    await conn.query('COMMIT');
    res.status(201).json({ ref: refs[0], refs, added: refs.length });
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined);
    if ((err as { code?: string }).code === '23505') {
      return res.status(409).json({ error: 'That receipt number is already on the wall.' });
    }
    console.error(`seva-wall ${opts.label} add error:`, (err as Error).message);
    res.status(500).json({ error: 'Could not add the record.' });
  } finally {
    conn.release();
  }
}

router.post('/', allow(...MANAGE), (req, res) => addRecords(req, res, { namesRequired: false, label: 'admin' }));

// A devotee adds a brick record: the honoree's name (what is printed) is required; the donation receipt number
// is optional. One brick is Rs 1,500, so a bigger amount allows that many names (see addRecords). Everything
// else is checked as for any added record, and it joins the same list for the team.
router.post('/devotee-record', allow('devotee'), requireFeature('bricks'), (req, res) => addRecords(req, res, { namesRequired: true, label: 'devotee' }));

// A devotee's own records: only what they added, with where each stands and, once the brick is printed
// and its picture is added, the picture (to preview, and to send to the donor on WhatsApp). Nobody
// else's records are reachable from here.
router.get('/mine', allow('devotee'), requireFeature('bricks'), async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT i.id AS ref, i.donor_name, i.honoree_name, i.phone, i.amount::float8 AS amount, i.receipt_number,
              i.kind::text AS kind, i.status::text AS status, i.created_at, i.share_token, i.crate,
              to_char(i.donated_on, 'YYYY-MM-DD') AS donated_on, i.priority::text AS priority,
              pic.id AS picture_id, pic.r2_key, pic.uploaded_at AS picture_at
         FROM seva_wall_items i
         LEFT JOIN LATERAL (
           -- The printer's picture shows as soon as it is uploaded, approved or not.
           SELECT sp.id, sp.r2_key, sp.uploaded_at FROM seva_wall_pictures sp
            WHERE sp.item_id = i.id AND sp.state = 'current'
            ORDER BY sp.uploaded_at DESC LIMIT 1
         ) pic ON TRUE
        WHERE i.created_by = $1 AND i.donation_id IS NULL
        -- Bricks not printed yet first, then the rest, newest first.
        ORDER BY (i.status IN ('to_print', 'needs_reprint')) DESC, i.created_at DESC
        LIMIT 200`,
      [req.user!.userId]
    );
    const baseUrl = publicBase(req);
    res.json({
      rows: r.rows.map(({ r2_key, picture_id, picture_at, share_token, ...row }) => ({
        ...row,
        has_image: !!picture_id,
        uploaded_at: picture_at ?? null,
        // What the WhatsApp message carries: the picture's own address when it is stored publicly,
        // else the brick's share page (which shows the picture as a preview card).
        image_url: picture_id && r2_key ? publicUrl(r2_key) : null,
        share_url: picture_id && share_token ? `${baseUrl}/b/${share_token}` : null,
      })),
    });
  } catch (err) {
    console.error('seva-wall mine error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load your records.' });
  }
});

// The devotee shared their brick's picture with the donor on WhatsApp. If it was still waiting for approval, it is done:
// the donor already has it, so the callers must not send it again. Only the devotee's own brick moves.
router.post('/mine/:ref/shared', allow('devotee'), async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.params.ref))) return res.status(404).json({ error: 'Record not found.' });
    const moved = await pool.query(
      `UPDATE seva_wall_items
          SET status = 'sent', sent_at = NOW(), sent_by = $2, reviewed_by = $2, reviewed_at = NOW(),
              review_note = NULL, awaiting_reply_at = NULL, updated_at = NOW()
        WHERE id = $1 AND created_by = $2 AND status = 'in_review' RETURNING id`,
      [String(req.params.ref), req.user!.userId]
    );
    if (moved.rowCount) await logEvent(pool, String(req.params.ref), 'devotee_shared', req.user!.userId, 'Devotee shared the picture on WhatsApp before approval');
    res.json({ ok: true, finished: !!moved.rowCount });
  } catch (err) {
    console.error('seva-wall mine shared error:', (err as Error).message);
    res.status(500).json({ error: 'Could not save that.' });
  }
});

// A devotee corrects the details of a brick they added. Until the brick is printed everything can change; once it is
// printed (or approved) the name on the brick and the amount are fixed, but the donor's name, number, receipt and
// date can still be corrected. Only their own, and not once the donor has been sent the picture.
router.patch('/mine/:ref', allow('devotee'), requireFeature('bricks'), async (req, res) => {
  try {
    const ref = String(req.params.ref);
    if (!UUID_RE.test(ref)) return res.status(404).json({ error: 'Record not found.' });
    const cur = (
      await pool.query(
        `SELECT id, status::text AS status, kind::text AS kind, honoree_name, amount::float8 AS amount, receipt_number
           FROM seva_wall_items WHERE id = $1 AND created_by = $2 AND donation_id IS NULL`,
        [ref, req.user!.userId]
      )
    ).rows[0];
    if (!cur) return res.status(404).json({ error: 'Record not found.' });
    if (cur.status === 'sent') return res.status(409).json({ error: 'This brick has been sent to the donor, so it can no longer be edited.' });
    const notPrinted = cur.status === 'to_print' || cur.status === 'needs_reprint';
    const b = req.body ?? {};
    const honoree = notPrinted ? String(b.honoree_name ?? '').trim() : String(cur.honoree_name ?? '');
    const amountIn = notPrinted ? b.amount : cur.amount;
    const cleaned = cleanRecord({
      donor_name: b.donor_name,
      honoree_name: honoree,
      phone: b.phone,
      amount: amountIn,
      receipt_number: b.receipt_number,
      kind: cur.kind,
      priority: PRIORITIES.includes(String(b.priority) as never) ? b.priority : 'medium',
      donated_on: b.donated_on,
    });
    if (!cleaned.record) {
      const text = cleaned.error!;
      return res.status(400).json({ error: text[0].toUpperCase() + text.slice(1) + '.' });
    }
    const r = cleaned.record;
    if (notPrinted && !r.honoree_name) return res.status(400).json({ error: 'Enter the name to print on the brick.' });
    if (r.receipt_number && r.receipt_number.toLowerCase() !== String(cur.receipt_number ?? '').toLowerCase()) {
      const hit = await pool.query(
        `SELECT 1 FROM donations WHERE lower(btrim(receipt_number)) = lower($1)
         UNION ALL
         SELECT 1 FROM seva_wall_items WHERE id <> $2 AND donation_id IS NULL AND lower(receipt_number) = lower($1)`,
        [r.receipt_number, cur.id]
      );
      if (hit.rowCount) return res.status(409).json({ error: 'That receipt number is already in DRM.' });
    }
    await pool.query(
      `UPDATE seva_wall_items
          SET donor_name = $2, honoree_name = NULLIF($3, ''), phone = $4, amount = $5, receipt_number = NULLIF($6, ''),
              donated_on = NULLIF($7, '')::date, priority = $8, updated_at = NOW()
        WHERE id = $1`,
      [cur.id, r.donor_name, r.honoree_name, r.phone, r.amount, r.receipt_number, r.donated_on, r.priority]
    );
    await logEvent(pool, cur.id, 'devotee_edited', req.user!.userId, 'Devotee edited the details');
    res.json({ ok: true });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') return res.status(409).json({ error: 'That receipt number is already on the wall.' });
    console.error('seva-wall devotee edit error:', (err as Error).message);
    res.status(500).json({ error: 'Could not save the changes.' });
  }
});

// A devotee uploads the picture of a brick of theirs that is still not printed. It then goes to the callers to
// approve, exactly as when the printer uploads it.
router.post('/mine/:ref/image', allow('devotee'), async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.params.ref))) return res.status(404).json({ error: 'Record not found.' });
    const own = await pool.query(
      `SELECT status::text AS status FROM seva_wall_items WHERE id = $1 AND created_by = $2 AND donation_id IS NULL`,
      [String(req.params.ref), req.user!.userId]
    );
    if (!own.rowCount) return res.status(404).json({ error: 'Record not found.' });
    if (!['to_print', 'needs_reprint'].includes(own.rows[0].status)) {
      return res.status(409).json({ error: 'This brick already has its picture.' });
    }
    const r = await storePicture(String(req.params.ref), req.user!.userId, req.body?.mime, req.body?.base64);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error('seva-wall devotee upload error:', (err as Error).message);
    res.status(500).json({ error: 'Could not save the picture.' });
  }
});

// The picture of one of a devotee's own bricks.
router.get('/mine/:ref/image', allow('devotee'), async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.params.ref))) return res.status(404).json({ error: 'No picture for this record.' });
    const r = await pool.query(
      `SELECT sp.mime, sp.data, sp.r2_key
         FROM seva_wall_pictures sp JOIN seva_wall_items i ON i.id = sp.item_id
        WHERE i.id = $1 AND i.created_by = $2 AND sp.state = 'current'
        ORDER BY sp.uploaded_at DESC LIMIT 1`,
      [String(req.params.ref), req.user!.userId]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'No picture for this record.' });
    const bytes: Buffer | null = r.rows[0].r2_key ? await getObject(r.rows[0].r2_key) : r.rows[0].data;
    if (!bytes) return res.status(404).json({ error: 'The picture could not be read. Try again.' });
    res.setHeader('Content-Type', r.rows[0].mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(bytes);
  } catch (err) {
    console.error('seva-wall mine image error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the picture.' });
  }
});

// Many records from a sheet. The caller sends the sheet as it read it (headings
// plus rows of text); the headings are matched to the fields here, so the rule for
// "what counts as a Phone column" lives in one place. With dry_run the rows are
// only checked, so the person sees what would happen before anything is written.
// Good rows are added and bad rows are reported with their sheet row number - one
// bad row never blocks the rest.
router.post('/bulk', allow(...MANAGE), async (req, res) => {
  const headers: string[] = Array.isArray(req.body?.headers) ? req.body.headers.map(String) : [];
  const rows: unknown[][] = Array.isArray(req.body?.rows) ? req.body.rows : [];
  const numbers: number[] = Array.isArray(req.body?.row_numbers) ? req.body.row_numbers.map(Number) : [];
  const dryRun = req.body?.dry_run !== false;
  if (!headers.length || !rows.length) return res.status(400).json({ error: 'The file has no rows.' });
  if (rows.length > 2000) return res.status(400).json({ error: 'Upload 2,000 rows or fewer at a time.' });
  // One devotee for the whole sheet, when the sheet is theirs: every brick is filed under them.
  const owner = await devoteeAccount(req.body?.devotee_id);
  if (owner.error) return res.status(400).json({ error: owner.error });

  // Which column is which field.
  const column: Partial<Record<keyof NewRecord, number>> = {};
  headers.forEach((h, i) => {
    const key = squash(h);
    for (const field of Object.keys(HEADINGS) as (keyof NewRecord)[]) {
      if (column[field] === undefined && HEADINGS[field].includes(key)) column[field] = i;
    }
  });
  const missing = REQUIRED_COLUMNS.filter((f) => column[f] === undefined);
  if (missing.length) {
    return res.status(400).json({
      error: `The file needs a column for: ${missing.map((f) => COLUMN_LABEL[f]).join(', ')}.`,
      missing: missing.map((f) => COLUMN_LABEL[f]),
    });
  }

  type Outcome = { row: number; status: 'ok' | 'error' | 'duplicate'; message?: string; donor_name?: string };
  const outcomes: Outcome[] = [];
  const good: { record: NewRecord; at: number }[] = [];
  const seen = new Map<string, number>();

  try {
    for (let i = 0; i < rows.length; i++) {
      const at = numbers[i] ?? i + 2; // sheet row number: headings are row 1
      const raw: Partial<Record<keyof NewRecord, unknown>> = {};
      for (const f of Object.keys(column) as (keyof NewRecord)[]) raw[f] = rows[i][column[f]!];
      if (Object.values(raw).every((v) => !String(v ?? '').trim())) continue; // a blank line
      const cleaned = cleanRecord({ ...raw, kind: raw.kind || 'brick', honoree_name: '' });
      if (!cleaned.record) {
        outcomes.push({ row: at, status: 'error', message: cleaned.error, donor_name: String(raw.donor_name ?? '').trim() });
        continue;
      }
      const base = cleaned.record;
      // A donor who gave for several bricks puts the names in one cell, separated by ; (Rs 1,500 each). The same
      // donor can also be on several rows, one name each.
      const names = namesFromCell(raw.honoree_name);
      const allowed = namesAllowed(base.amount);
      if (names.length > allowed) {
        outcomes.push({ row: at, status: 'error', message: `Rs ${base.amount} is enough for ${allowed} name${allowed > 1 ? 's' : ''} (Rs ${WALL_MIN_AMOUNT} each) but ${names.length} are listed`, donor_name: base.donor_name });
        continue;
      }
      const parts = splitRecord(base, names);
      const keyOf = (r: NewRecord) => [r.donor_name.toLowerCase(), r.phone, r.amount, r.kind, r.donated_on, r.honoree_name.toLowerCase(), r.receipt_number.toLowerCase()].join('|');
      const dupRow = parts.map((r) => seen.get(keyOf(r))).find(Boolean);
      if (dupRow) {
        outcomes.push({ row: at, status: 'duplicate', message: `repeated in this file (same as row ${dupRow})`, donor_name: base.donor_name });
        continue;
      }
      let why: string | null = null;
      for (const r of parts) {
        why = await duplicateOf(pool, r, { againstDonations: parts.length === 1 });
        if (why) break;
      }
      if (why) {
        outcomes.push({ row: at, status: 'duplicate', message: why, donor_name: base.donor_name });
        continue;
      }
      for (const r of parts) seen.set(keyOf(r), at);
      for (const r of parts) good.push({ record: r, at });
      outcomes.push({ row: at, status: 'ok', donor_name: base.donor_name });
    }

    let added = 0;
    if (!dryRun && good.length) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const g of good) {
          await insertRecord(client, g.record, owner.userId ?? req.user?.userId ?? null);
          added++;
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    }

    res.json({
      dry_run: dryRun,
      ready: good.length,
      added,
      problems: outcomes.filter((o) => o.status === 'error').length,
      duplicates: outcomes.filter((o) => o.status === 'duplicate').length,
      // Only the rows that need a look, so a 2,000-row sheet does not come back as 2,000 lines.
      issues: outcomes.filter((o) => o.status !== 'ok').slice(0, 200),
    });
  } catch (err) {
    console.error('seva-wall bulk error:', (err as Error).message);
    res.status(500).json({ error: 'Could not add the records. Nothing was added.' });
  }
});

/* ------------------------------------------------------- one row, by ref */

interface Item {
  id: string;
  donation_id: string | null;
  status: string;
  priority: string;
  called_at: Date | null;
  awaiting_reply_at: Date | null;
}

/**
 * The item row for a wall row, creating it the first time something is done to a
 * donation that has none yet. Refuses a donation that is not on the wall.
 */
async function itemFor(ref: string): Promise<Item | null> {
  if (!UUID_RE.test(ref)) return null;
  const existing = await pool.query(
    'SELECT id, donation_id, status, priority, called_at, awaiting_reply_at FROM seva_wall_items WHERE id = $1 OR donation_id = $1',
    [ref]
  );
  if (existing.rows[0]) return existing.rows[0] as Item;
  const onWall = await pool.query(`SELECT 1 FROM (${derivedSql()}) w WHERE w.ref = $1`, [ref]);
  if (!onWall.rowCount) return null;
  const made = await pool.query(
    `INSERT INTO seva_wall_items (donation_id) VALUES ($1)
     ON CONFLICT (donation_id) DO UPDATE SET donation_id = EXCLUDED.donation_id
     RETURNING id, donation_id, status, priority, called_at, awaiting_reply_at`,
    [ref]
  );
  return made.rows[0] as Item;
}

/** Write down a step in a brick's life. Never fatal: the step itself already happened. */
export async function logEvent(
  q: { query: (sql: string, values: unknown[]) => Promise<unknown> },
  itemId: string,
  action: string,
  userId: string | undefined,
  note?: string
) {
  try {
    await q.query('INSERT INTO seva_wall_events (item_id, action, note, by_user) VALUES ($1, $2, $3, $4)', [
      itemId, action, note ?? null, userId ?? null,
    ]);
  } catch (e) {
    console.error('seva-wall event log failed (non-fatal):', (e as Error).message);
  }
}

/**
 * Record a Seva wall call in the ordinary call log, the way Nearly gave and queue
 * calls are recorded, so it counts in My calls, the reports and the donor's history.
 *
 * It goes against the donor's lead - the one they already have, or a new one made
 * with the closed "Seva wall donor" status so it never joins a queue. The two
 * dispositions used move no status and book no follow-up (see the schema note).
 * Never fatal: the Seva wall's own record of the call has already been saved.
 */
async function trackCall(
  ref: string,
  outcome: string,
  note: string,
  user: { userId?: string; role?: string } | undefined
) {
  try {
    const found = await ensureWallLead(ref, user);
    if (!found) return;
    await logCallForLead(
      found.leadId,
      {
        disposition: outcome === 'answered' ? 'seva_wall_answered' : 'seva_wall_no_answer',
        direction: 'outbound',
        note: note ? `Seva wall (${found.label}): ${note}` : `Seva wall (${found.label})`,
      },
      user ? { userId: user.userId, role: user.role } : null
    );
  } catch (e) {
    console.error('seva-wall call tracking failed (non-fatal):', (e as Error).message);
  }
}

/**
 * The donor's lead, made if they have none - the one thing a call needs before
 * the phone app will keep its recording. The app only reports calls to numbers
 * that are leads, so this runs when the caller taps Call, not when they log the
 * outcome minutes later. Null when the brick has no usable phone number.
 */
async function ensureWallLead(ref: string, user: { userId?: string; role?: string } | undefined) {
  const w = await pool.query(`SELECT w.donor_name, w.phone, w.kind FROM ${wallSql(false)} WHERE w.ref = $1`, [ref]);
  const row = w.rows[0];
  const phone = String(row?.phone ?? '').replace(/\D/g, '').slice(-10);
  if (!row || phone.length !== 10) return null;
  const label = KIND_NAME[row.kind] ?? 'Seva';
  const { lead } = await upsertLead(
    {
      phone,
      name: row.donor_name,
      source_detail: `Seva wall - ${label}`,
      status: 'seva_wall',
      // A caller's own calls belong to them, as with Nearly gave; an admin's leave it free.
      assigned_to: user?.role === 'caller' ? user.userId ?? null : null,
      tags: ['seva_wall'],
    },
    user?.userId ?? null
  );
  return { leadId: String(lead.id), label };
}

const KIND_NAME: Record<string, string> = { brick: 'Brick seva', square: 'Square foot seva', mandir: 'Mandir nirmana seva' };

const notFound = (res: Response) => res.status(404).json({ error: 'That record is not on the seva wall.' });

router.patch('/:ref', allow(...MANAGE), async (req, res) => {
  const priority = String(req.body?.priority ?? '');
  if (!(PRIORITIES as readonly string[]).includes(priority)) {
    return res.status(400).json({ error: 'Choose high, medium or low.' });
  }
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    await pool.query('UPDATE seva_wall_items SET priority = $2, updated_at = NOW() WHERE id = $1', [item.id, priority]);
    res.json({ ref: String(req.params.ref), priority });
  } catch (err) {
    console.error('seva-wall priority error:', (err as Error).message);
    res.status(500).json({ error: 'Could not change the priority.' });
  }
});

// Admin only: delete a brick record for good (its picture, chat notes and history go with it). The
// donor's donation is not touched - only the wall entry. Used to clear records filed by mistake.
router.delete('/:ref', allow(...MANAGE), async (req, res) => {
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const client = await pool.connect();
    let keys: string[] = [];
    try {
      await client.query('BEGIN');
      const pics = await client.query('SELECT r2_key FROM seva_wall_pictures WHERE item_id = $1', [item.id]);
      keys = pics.rows.map((p) => p.r2_key).filter(Boolean);
      await client.query('DELETE FROM seva_wall_items WHERE id = $1', [item.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    for (const k of keys) void deleteObject(k);
    console.log(`seva-wall: ${req.user?.userId ?? 'admin'} deleted brick ${item.id}`);
    res.json({ ok: true, ref: String(req.params.ref) });
  } catch (err) {
    console.error('seva-wall delete error:', (err as Error).message);
    res.status(500).json({ error: 'Could not delete the brick.' });
  }
});

// The printer uploads the picture of the printed brick. That moves it to the Seva
// wall for review. It can be uploaded again - to replace a picture that is not
// good - while the brick is still to print, sent back, or waiting with nobody
// having called yet. Once a caller has called or sent it, the picture is what the
// donor was told about, so it is locked.
//
// ONE PICTURE PER BRICK. The new file replaces the old one and the old file is
// deleted (the database copy and the R2 object), so storage never fills with
// pictures nobody will look at. The same file uploaded again is refused.
type Stored = { status: number; body: Record<string, unknown>; itemId?: string };

/** Put a brick's one picture in (replacing any earlier one). Shared by the printer's upload and the live counter. */
async function storePicture(ref: string, userId: string | undefined, mimeIn: unknown, base64In: unknown): Promise<Stored> {
  const mime = String(mimeIn ?? '').toLowerCase();
  const base64 = String(base64In ?? '');
  if (!IMAGE_TYPES.includes(mime)) return { status: 400, body: { error: 'Upload a JPG, PNG or WebP picture.' } };
  if (!base64) return { status: 400, body: { error: 'No picture received.' } };
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length) return { status: 400, body: { error: 'Could not read that picture.' } };
  if (bytes.length > MAX_IMAGE_BYTES) return { status: 413, body: { error: 'That picture is over 5 MB. Use a smaller one.' } };
  const hash = createHash('sha256').update(bytes).digest('hex');

  const locked = (status: string, calledAt: unknown) =>
    status === 'sent'
      ? 'This brick has already been sent to the donor.'
      : status === 'in_review' && calledAt
      ? 'A caller has already started on this brick, so its picture cannot be changed.'
      : null;

  const item = await itemFor(ref);
  if (!item) return { status: 404, body: { error: 'Record not found.' } };
  const why = locked(item.status, item.called_at);
  if (why) return { status: 409, body: { error: why } };

  const pictureId = randomUUID();
  let r2Key: string | null = null;
  if (isConfigured() && !onTestDatabase()) {
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const key = `seva-wall/${item.id}/${pictureId}.${ext}`;
    if ((await putObject(key, bytes, mime)).ok) r2Key = key;
  }

  let replaced: { id: string; r2_key: string | null }[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Re-check under a lock so two uploads at once cannot both go through.
    const now = await client.query('SELECT status, called_at FROM seva_wall_items WHERE id = $1 FOR UPDATE', [item.id]);
    const why2 = locked(now.rows[0].status, now.rows[0].called_at);
    if (why2) {
      await client.query('ROLLBACK');
      if (r2Key) void deleteObject(r2Key);
      return { status: 409, body: { error: why2 } };
    }
    const same = await client.query('SELECT 1 FROM seva_wall_pictures WHERE item_id = $1 AND sha256 = $2', [item.id, hash]);
    if (same.rowCount) {
      await client.query('ROLLBACK');
      if (r2Key) void deleteObject(r2Key);
      return { status: 409, body: { error: 'That is the same picture as before. Upload the new one.' } };
    }
    const old = await client.query('SELECT id, r2_key FROM seva_wall_pictures WHERE item_id = $1', [item.id]);
    replaced = old.rows;
    await client.query('DELETE FROM seva_wall_pictures WHERE item_id = $1', [item.id]);
    await client.query(
      `INSERT INTO seva_wall_pictures (id, item_id, mime, data, r2_key, size_bytes, sha256, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [pictureId, item.id, mime, r2Key ? null : bytes, r2Key, bytes.length, hash, userId ?? null]
    );
    await client.query(
      `UPDATE seva_wall_items
          SET status = 'in_review', review_note = NULL, awaiting_reply_at = NULL,
              share_token = COALESCE(share_token, $2), updated_at = NOW()
        WHERE id = $1`,
      [item.id, randomBytes(16).toString('hex')]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (r2Key) void deleteObject(r2Key);
    throw e;
  } finally {
    client.release();
  }

  // The new picture is safely in; now the old files can go. A failure here only
  // leaves an orphan in the bucket, never a lost picture, so it is logged and
  // not raised.
  for (const o of replaced) if (o.r2_key) void deleteObject(o.r2_key);
  await logEvent(pool, item.id, replaced.length ? 'replaced' : 'uploaded', userId);
  return { status: 201, body: { ref, status: 'in_review', replaced: replaced.length > 0 }, itemId: item.id };
}

// The crate the printed brick is kept in: the printer writes its number after printing (an admin can too).
// Empty clears it.
router.post('/:ref/crate', allow(...UPLOAD), async (req, res) => {
  const crate = String(req.body?.crate ?? '').trim().toUpperCase();
  if (crate && !/^[A-Z0-9][A-Z0-9 \-/]{0,19}$/.test(crate)) {
    return res.status(400).json({ error: 'Use letters and numbers only for the crate, e.g. 12 or A3.' });
  }
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    await pool.query('UPDATE seva_wall_items SET crate = NULLIF($2, \'\'), updated_at = NOW() WHERE id = $1', [item.id, crate]);
    await logEvent(pool, item.id, 'crate', req.user?.userId, crate || 'cleared');
    res.json({ ref: String(req.params.ref), crate: crate || null });
  } catch (err) {
    console.error('seva-wall crate error:', (err as Error).message);
    res.status(500).json({ error: 'Could not save the crate number.' });
  }
});

router.post('/:ref/image', allow(...UPLOAD), async (req, res) => {
  try {
    const r = await storePicture(String(req.params.ref), req.user?.userId, req.body?.mime, req.body?.base64);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error('seva-wall upload error:', (err as Error).message);
    res.status(500).json({ error: 'Could not save the picture.' });
  }
});

// THE LIVE COUNTER. At an event the brick is printed on the spot, the donor takes it away, and the receipt is
// raised in DRM afterwards - so the brick must not come back to "Bricks to print". The person at the counter
// photographs the printed brick and this records it against the donation: the picture goes in, the donor has
// been met in person (so "called" is done), and if the photo was also shared with them on WhatsApp the brick
// is finished. Not shared yet: it waits on the callers' Seva wall to be sent, with nothing left to print.
//
// Whoever raises receipts may do it - not only the printer, who has no receipt screen.
const COUNTER: UserRole[] = ['admin', 'accountant', 'volunteer_coordinator', 'caller'];

/**
 * The DRM donation a counter brick belongs to. A receipt raised in DRM hands back the donation's id. A QR
 * receipt only knows the site's own id (external_ref), and DRM may not have the donation yet - then it is
 * fetched from the site by the donor's number, the same way a hand-raised receipt is brought in.
 */
async function counterDonationId(b: Record<string, unknown>): Promise<string | null> {
  const direct = String(b.donation_id ?? '');
  if (UUID_RE.test(direct)) return direct;
  const ext = String(b.external_ref ?? '').trim();
  if (!ext) return null;
  const find = async () => (await pool.query('SELECT id FROM donations WHERE external_ref = $1 LIMIT 1', [ext])).rows[0]?.id as string | undefined;
  let id = await find();
  const site = String(b.site ?? 'hkmv') as SiteKey;
  const phone = String(b.phone ?? '').replace(/\D/g, '').slice(-10);
  if (!id && (site === 'hkmv' || site === 'annadan') && phone.length === 10 && isSiteConfigured(site)) {
    try {
      const snap = await fetchDonorSnapshot(site, phone);
      if (snap?.found) await upsertDonorSnapshot(snap, site);
    } catch (e) {
      console.error('seva-wall counter: could not fetch the donation (non-fatal):', (e as Error).message);
    }
    id = await find();
  }
  return id ?? null;
}

router.post('/counter', allow(...COUNTER), async (req, res) => {
  try {
    const ref = await counterDonationId(req.body ?? {});
    if (!ref) {
      return res.status(404).json({ error: 'DRM has not received this donation yet. Try again in a minute, or add the picture from Bricks to print.' });
    }
    const stored = await storePicture(ref, req.user?.userId, req.body?.mime, req.body?.base64);
    if (stored.status !== 201 || !stored.itemId) return res.status(stored.status).json(stored.body);
    const shared = req.body?.shared === true;
    const uid = req.user?.userId ?? null;
    const r = await pool.query(
      `UPDATE seva_wall_items
          SET called_at = COALESCE(called_at, NOW()), called_by = COALESCE(called_by, $2),
              whatsapp_sent_at = CASE WHEN $3::boolean THEN COALESCE(whatsapp_sent_at, NOW()) ELSE whatsapp_sent_at END,
              whatsapp_sent_by = CASE WHEN $3::boolean THEN COALESCE(whatsapp_sent_by, $2) ELSE whatsapp_sent_by END,
              status  = CASE WHEN $3::boolean THEN 'sent' ELSE status END,
              sent_at = CASE WHEN $3::boolean THEN COALESCE(sent_at, NOW()) ELSE sent_at END,
              sent_by = CASE WHEN $3::boolean THEN COALESCE(sent_by, $2) ELSE sent_by END,
              updated_at = NOW()
        WHERE id = $1 AND status = 'in_review'
        RETURNING status`,
      [stored.itemId, uid, shared]
    );
    await logEvent(pool, stored.itemId, 'counter', req.user?.userId, shared ? 'Printed at the counter; shared with the donor' : 'Printed at the counter');
    res.status(201).json({ ref, status: r.rows[0]?.status ?? 'in_review', finished: r.rows[0]?.status === 'sent' });
  } catch (err) {
    console.error('seva-wall counter error:', (err as Error).message);
    res.status(500).json({ error: 'Could not save the brick.' });
  }
});

// A printer may look at the pictures of the bricks on their lists - the one they
// uploaded, and the one that was sent back while they redo it. `?which=previous`
// is the picture that was sent back; without it, the current one.
router.get('/:ref/image', allow(...LOOK), async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.params.ref))) return res.status(404).json({ error: 'No picture for this record.' });
    const printerOnly = req.user!.role === 'brick_printer' ? `AND i.status IN ('in_review', 'needs_reprint')` : '';
    const previous = req.query.which === 'previous' ? `AND sp.state = 'sent_back'` : '';
    const r = await pool.query(
      `SELECT sp.mime, sp.data, sp.r2_key
         FROM seva_wall_pictures sp
         JOIN seva_wall_items i ON i.id = sp.item_id
        WHERE (i.id = $1 OR i.donation_id = $1) ${printerOnly} ${previous}
        ORDER BY sp.uploaded_at DESC
        LIMIT 1`,
      [String(req.params.ref)]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'No picture for this record.' });
    const bytes: Buffer | null = r.rows[0].r2_key ? await getObject(r.rows[0].r2_key) : r.rows[0].data;
    if (!bytes) return res.status(404).json({ error: 'The picture could not be read. Try again.' });
    res.setHeader('Content-Type', r.rows[0].mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(bytes);
  } catch (err) {
    console.error('seva-wall image error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the picture.' });
  }
});

// LOG A CALL. The caller says how it went - the donor answered or did not - and
// may leave a note ("wants to give another brick", "ring after Diwali") and the
// day to call again. That morning a notification appears in the bell (see
// raiseWallReminders); the brick does not move in the table. Each call is kept in
// the events log; the item holds the latest.
//
//   answered     the donor was reached: the brick is now "called, picture not
//                sent yet". Logging a later call clears an earlier follow-up day
//                unless a new one is given - the promise was kept.
//   no_answer    nobody picked up: it stays among the bricks still to call, with
//                a count of tries, so it is not mistaken for one that was reached.
// The caller has tapped Call. Makes sure the donor is a lead now, so the phone app
// keeps this call and its recording. Never fatal: the call is not held up by it.
router.post('/:ref/call-start', allow(...REVIEW), async (req, res) => {
  try {
    const found = await ensureWallLead(String(req.params.ref), req.user);
    res.json({ ok: !!found });
  } catch (e) {
    console.error('seva-wall call-start failed (non-fatal):', (e as Error).message);
    res.json({ ok: false });
  }
});

router.post('/:ref/call', allow(...REVIEW), async (req, res) => {
  const outcome = String(req.body?.outcome ?? '');
  if (!['answered', 'no_answer'].includes(outcome)) {
    return res.status(400).json({ error: 'Say whether the donor answered or not.' });
  }
  const note = String(req.body?.note ?? '').trim().slice(0, 500);
  const day = String(req.body?.follow_up_on ?? '').trim();
  // An answered call has something to record - what the donor said. A call nobody
  // picked up needs nothing: it is one tap.
  if (outcome === 'answered' && !note) {
    return res.status(400).json({ error: 'Write what the donor said.' });
  }
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'The follow-up date is not valid.' });
  try {
    if (day) {
      const ok = await pool.query(`SELECT ($1::date >= CURRENT_DATE) AS ok`, [day]);
      if (!ok.rows[0].ok) return res.status(400).json({ error: 'Pick today or a day after today to call again.' });
    }
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const r = await pool.query(
      `UPDATE seva_wall_items
          SET status            = CASE WHEN $2 = 'answered' AND whatsapp_sent_at IS NOT NULL AND NULLIF($5, '') IS NULL
                                       THEN 'sent' ELSE status END,
              sent_at           = CASE WHEN $2 = 'answered' AND whatsapp_sent_at IS NOT NULL AND NULLIF($5, '') IS NULL
                                       THEN whatsapp_sent_at ELSE sent_at END,
              sent_by           = CASE WHEN $2 = 'answered' AND whatsapp_sent_at IS NOT NULL AND NULLIF($5, '') IS NULL
                                       THEN whatsapp_sent_by ELSE sent_by END,
              called_at         = CASE WHEN $2 = 'answered' THEN COALESCE(called_at, NOW()) ELSE called_at END,
              called_by         = CASE WHEN $2 = 'answered' THEN COALESCE(called_by, $3) ELSE called_by END,
              call_attempts     = call_attempts + 1,
              last_call_outcome = $2,
              last_call_note    = NULLIF($4, ''),
              last_call_at      = NOW(),
              follow_up_on      = NULLIF($5, '')::date,
              follow_up_by      = CASE WHEN NULLIF($5, '') IS NULL THEN NULL ELSE $3 END,
              follow_up_alerted_on = NULL,
              updated_at        = NOW()
        WHERE id = $1 AND status = 'in_review'
        RETURNING call_attempts, follow_up_on, status`,
      [item.id, outcome, req.user?.userId ?? null, note, day]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'Only a brick whose picture is waiting to be sent can have a call logged.' });
    try {
      await pool.query(
        'INSERT INTO seva_wall_events (item_id, action, note, by_user, follow_up_on) VALUES ($1, $2, NULLIF($3, \'\'), $4, NULLIF($5, \'\')::date)',
        [item.id, outcome === 'answered' ? 'called' : 'no_answer', note, req.user?.userId ?? null, day]
      );
      if (r.rows[0].status === 'sent') await logEvent(pool, item.id, 'sent', req.user?.userId);
      await trackCall(String(req.params.ref), outcome, note, req.user);
    } catch (e) {
      console.error('seva-wall event log failed (non-fatal):', (e as Error).message);
    }
    res.json({ ref: String(req.params.ref), outcome, attempts: r.rows[0].call_attempts, follow_up_on: r.rows[0].follow_up_on, status: r.rows[0].status });
  } catch (err) {
    console.error('seva-wall call error:', (err as Error).message);
    res.status(500).json({ error: 'Could not log the call.' });
  }
});

/**
 * Raise the bell notification for every follow-up day that has come.
 *
 * When a caller logs a call and picks a day to ring the donor again, that morning
 * (from 9, India time) a notification appears in the bell - once, whatever the
 * number of tabs or refreshes, because ref_key is unique and the item remembers
 * the day it was raised for. It runs from a timer, so it does not depend on
 * anybody having DRM open. The brick itself is not moved in the table.
 */
export async function raiseWallReminders(): Promise<number> {
  const hour = Number((await pool.query(`SELECT EXTRACT(HOUR FROM NOW())::int AS h`)).rows[0].h);
  if (hour < Number(process.env.SEVA_REMINDER_FROM_HOUR ?? 9)) return 0;
  const due = await pool.query(
    `SELECT i.id, COALESCE(i.donation_id, i.id) AS ref, i.follow_up_on, i.last_call_note, u.name AS set_by
       FROM seva_wall_items i
       LEFT JOIN users u ON u.id = i.follow_up_by
      WHERE i.status = 'in_review' AND i.follow_up_on <= CURRENT_DATE
        AND i.follow_up_alerted_on IS DISTINCT FROM i.follow_up_on`
  );
  if (!due.rowCount) return 0;
  const people = await pool.query(
    `SELECT w.ref, w.donor_name, w.kind, w.phone FROM ${wallSql()} WHERE w.ref = ANY($1::uuid[])`,
    [due.rows.map((r) => r.ref)]
  );
  const byRef = new Map(people.rows.map((p) => [p.ref, p]));
  const KIND: Record<string, string> = { brick: 'Brick seva', square: 'Square foot seva', mandir: 'Mandir nirmana seva' };
  let raised = 0;
  for (const r of due.rows) {
    const p = byRef.get(r.ref);
    if (!p) continue; // not on the wall (before the start day): no reminder
    const body =
      [p?.kind ? KIND[p.kind] : '', r.last_call_note ?? ''].filter(Boolean).join(' - ') +
      (r.set_by ? ` (asked by ${r.set_by})` : '');

    const fresh = await notify({
      kind: 'seva_wall',
      title: `Call ${p?.donor_name ?? 'the donor'} today`,
      body: body || null,
      // Opens the Seva wall already searched for this donor, so the brick is right there.
      link: p?.phone ? `/seva-wall?search=${p.phone}` : '/seva-wall',
      phone: p?.phone ?? null,
      refKey: `sw:${r.id}:${r.follow_up_on}`,
    });
    await pool.query('UPDATE seva_wall_items SET follow_up_alerted_on = follow_up_on WHERE id = $1', [r.id]);
    if (fresh) raised++;
  }
  return raised;
}

// "Call answered": the caller reached the donor. It is a mark on a brick that is
// waiting to be sent, not a status of its own, and it is what moves the row from
// "not called" to "called, picture not sent yet" in the Seva wall table.
router.post('/:ref/called', allow(...REVIEW), async (req, res) => {
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const r = await pool.query(
      `UPDATE seva_wall_items
          SET called_at = COALESCE(called_at, NOW()), called_by = COALESCE(called_by, $2), updated_at = NOW()
        WHERE id = $1 AND status = 'in_review'
        RETURNING id`,
      [item.id, req.user?.userId ?? null]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'Only a brick whose picture is waiting to be sent can be marked called.' });
    await logEvent(pool, item.id, 'called', req.user?.userId);
    res.json({ ref: String(req.params.ref), called: true });
  } catch (err) {
    console.error('seva-wall called error:', (err as Error).message);
    res.status(500).json({ error: 'Could not mark it called.' });
  }
});

// "WhatsApp sent": the message and picture have gone to the donor. DRM cannot see
// WhatsApp, so this is the caller's own word, recorded with who and when - which is
// why it is a button they press and not something the WhatsApp link does itself.
// The caller found the brick cannot go on WhatsApp (the number is not on WhatsApp, or it was refused): move it to
// the "WhatsApp failed" tab, with the reason, so it can be worked another way.
router.post('/:ref/whatsapp-failed', allow(...REVIEW), async (req, res) => {
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const note = String(req.body?.note ?? '').trim().slice(0, 300) || 'Number is not on WhatsApp';
    const r = await pool.query(
      `UPDATE seva_wall_items SET whatsapp_failed_at = NOW(), whatsapp_failed_note = $2, updated_at = NOW()
        WHERE id = $1 AND status = 'in_review' AND whatsapp_sent_at IS NULL RETURNING id`,
      [item.id, note]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'Only a brick still waiting to be sent can be marked as failed on WhatsApp.' });
    await logEvent(pool, item.id, 'whatsapp_failed', req.user?.userId, note);
    res.json({ ref: String(req.params.ref), failed: true });
  } catch (err) {
    console.error('seva-wall whatsapp-failed error:', (err as Error).message);
    res.status(500).json({ error: 'Could not mark it.' });
  }
});

// Back to the normal list, to try WhatsApp again (the number was corrected, or the donor has written in since).
router.post('/:ref/whatsapp-retry', allow(...REVIEW), async (req, res) => {
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const r = await pool.query(
      `UPDATE seva_wall_items SET whatsapp_failed_at = NULL, whatsapp_failed_note = NULL, updated_at = NOW() WHERE id = $1 AND whatsapp_failed_at IS NOT NULL RETURNING id`,
      [item.id]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'This brick is not marked as failed on WhatsApp.' });
    await logEvent(pool, item.id, 'whatsapp_retry', req.user?.userId);
    res.json({ ref: String(req.params.ref), failed: false });
  } catch (err) {
    console.error('seva-wall whatsapp-retry error:', (err as Error).message);
    res.status(500).json({ error: 'Could not move it back.' });
  }
});

router.post('/:ref/mark-sent', allow(...REVIEW), async (req, res) => {
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    // Records that the message went out. The brick is FINISHED unless a call-again day is pending (then it stays
    // open with "WhatsApp sent" on it). The donor does not have to have answered a call first.
    const r = await pool.query(
      `UPDATE seva_wall_items
          SET whatsapp_sent_at = COALESCE(whatsapp_sent_at, NOW()),
              whatsapp_sent_by = COALESCE(whatsapp_sent_by, $2),
              status  = CASE WHEN follow_up_on IS NULL THEN 'sent' ELSE status END,
              sent_at = CASE WHEN follow_up_on IS NULL THEN COALESCE(whatsapp_sent_at, NOW()) ELSE sent_at END,
              sent_by = CASE WHEN follow_up_on IS NULL THEN COALESCE(whatsapp_sent_by, $2) ELSE sent_by END,
              whatsapp_failed_at = NULL, whatsapp_failed_note = NULL,
              updated_at = NOW()
        WHERE id = $1 AND status = 'in_review'
        RETURNING status`,
      [item.id, req.user?.userId ?? null]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'Only a brick whose picture is waiting to be sent can be marked sent.' });
    await logEvent(pool, item.id, 'whatsapp_sent', req.user?.userId);
    if (r.rows[0].status === 'sent') await logEvent(pool, item.id, 'sent', req.user?.userId);
    res.json({ ref: String(req.params.ref), status: r.rows[0].status, finished: r.rows[0].status === 'sent' });
  } catch (err) {
    console.error('seva-wall mark-sent error:', (err as Error).message);
    res.status(500).json({ error: 'Could not mark it sent.' });
  }
});


// SEND THE THANK-YOU ON WHATSAPP FROM DRM: the brick's picture with the message under it, sent from the
// temple's own number and kept in the WhatsApp chat so the donor's reply lands there.
//
// WhatsApp lets a business send a picture and a message freely only within 24 hours of the donor's last
// message to the temple. After that it must be an approved TEMPLATE with a picture in its header - used
// when FLAXXA_SEVA_THANKS_TEMPLATE names one (body {{1}} donor name, {{2}} the seva). With neither, the
// answer says so and the screen offers the caller's own WhatsApp (the wa.me link) instead.
//
// The brick is marked "WhatsApp sent" once WhatsApp reports the message delivered - not when it is handed
// over, because WhatsApp can still refuse it.
router.post('/:ref/send-whatsapp', allow(...REVIEW), async (req, res) => {
  try {
    const ref = String(req.params.ref);
    const item = await itemFor(ref);
    if (!item) return notFound(res);
    const row = (
      await pool.query(`SELECT w.phone, w.donor_name FROM ${wallSql(false)} WHERE w.ref = $1 OR w.item_id = $1`, [ref])
    ).rows[0] as { phone: string | null; donor_name: string | null } | undefined;
    const phone = String(row?.phone ?? '').replace(/\D/g, '');
    if (phone.length < 10) return res.status(400).json({ error: 'This donor has no phone number.', code: 'no_phone' });

    const message = String(req.body?.message ?? '').replace(/\r\n/g, '\n').trim();
    if (!message) return res.status(400).json({ error: 'Write the message first.', code: 'empty' });
    if (message.length > 1024) return res.status(400).json({ error: 'A message with a picture can be up to 1,024 characters. Shorten it.', code: 'too_long' });

    // The picture: the brick's latest one - or, when it is a WebP (which WhatsApp will not carry), the
    // JPEG the screen converted it to.
    let bytes: Buffer | null = null;
    let mime = '';
    const pic = (
      await pool.query(
        `SELECT sp.mime, sp.data, sp.r2_key FROM seva_wall_pictures sp JOIN seva_wall_items i ON i.id = sp.item_id
          WHERE i.id = $1 ORDER BY (sp.state = 'current') DESC, sp.uploaded_at DESC LIMIT 1`,
        [item.id]
      )
    ).rows[0];
    if (!pic) return res.status(409).json({ error: 'This brick has no picture yet.', code: 'no_picture' });
    bytes = pic.r2_key ? await getObject(pic.r2_key) : pic.data;
    mime = String(pic.mime || '');
    if (bytes && (sniffMime(bytes) === 'image/webp' || mime === 'image/webp') && req.body?.jpeg_base64) {
      bytes = Buffer.from(String(req.body.jpeg_base64), 'base64');
      mime = 'image/jpeg';
    }
    if (!bytes) return res.status(404).json({ error: 'The picture could not be read. Try again.', code: 'no_picture' });
    if (sniffMime(bytes) === 'image/webp') return res.status(422).json({ error: 'This picture is a WebP, which WhatsApp does not accept.', code: 'webp' });

    const conv = await ensureConversation(phone, row?.donor_name ?? null);
    if (!conv) return res.status(400).json({ error: 'This is not a WhatsApp number.', code: 'bad_number' });

    const file = { bytes, mime, filename: 'brick.jpg' };
    // The approved thank-you template is always the way when it is set up: Omni does not take a free-form
    // picture message ("No media file was uploaded"), and a template works inside and outside the 24 hours.
    // The free-form picture is only the fallback when no template is set up and the donor wrote in the last 24 hours.
    const tplName = process.env.FLAXXA_SEVA_THANKS_TEMPLATE;
    const tplFound = tplName ? (await chatTemplates().catch(() => [])).find((t) => t.name === tplName) : null;
    let out;
    if (!(tplFound && tplFound.header === 'IMAGE') && windowOpen(conv)) {
      out = await sendOutbound(conv, req.user!.userId, { kind: 'media', bytes, mime, filename: 'brick.jpg', caption: message, clientRef: req.body?.client_ref, wallRef: item.id });
    } else {
      const name = tplName;
      const tpl = tplFound;
      if (!tpl || tpl.header !== 'IMAGE') {
        return res.status(409).json({
          error: name
            ? 'The thank-you template is not available in WhatsApp right now.'
            : "This donor has not written to the temple in the last 24 hours, and WhatsApp only allows an approved template after that.",
          code: 'window_closed',
        });
      }
      const params = [String(row?.donor_name ?? 'Devotee').trim() || 'Devotee', String(req.body?.seva_label ?? 'seva').trim().slice(0, 60) || 'seva'].slice(0, tpl.paramCount);
      out = await sendOutbound(conv, req.user!.userId, { kind: 'template', name: tpl.name, language: tpl.language, params, file, clientRef: req.body?.client_ref, wallRef: item.id });
    }
    if (!out.ok) return res.status(out.httpStatus).json({ error: out.error, code: out.code });
    if (out.message.status === 'failed') return res.status(502).json({ error: out.message.error || 'WhatsApp did not accept the message.', code: 'failed' });

    // The brick is marked "WhatsApp sent" when WhatsApp reports it delivered (services/whatsappChat.ts).
    res.json({ ok: true, conversation_id: conv.id, via: out.message.msg_type === 'template' || tplFound?.header === 'IMAGE' ? 'template' : 'chat' });
  } catch (err) {
    console.error('seva-wall send-whatsapp error:', (err as Error).message);
    res.status(500).json({ error: 'Could not send. Try again.' });
  }
});

// A caller (or admin) approves the picture of a brick a DEVOTEE added. That finishes it, and the devotee
// is sent the picture on WhatsApp with the donor's name and number, so they can share it with the donor
// themselves. The brick is approved even if the WhatsApp cannot be sent - the answer says which, and
// the devotee sees the approved brick in their table either way.
// The "contribute again" link for a brick's thank-you message, so the money it brings is credited right.
//   A caller: THEIR OWN link for that seva's page - the same saved link in My links, with the caller's own utm_campaign
//             code ("radha-brick-seva"), so a gift made through it counts for them. If they have none for this page yet
//             it is made now (once), so it also shows in their My links.
//   An admin: the plain campaign page, no code.
// The mandir seva has no page of its own yet, so it gets no link.
const CONTRIBUTE_PAGE: Record<string, { url: string; path: string; label: string; seva: string }> = {
  brick: { url: 'https://www.harekrishnavizag.org/brick-seva-campaign', path: 'brick-seva-campaign', label: 'Brick seva', seva: 'Brick seva' },
  square: { url: 'https://www.harekrishnavizag.org/sqft-seva-campaign', path: 'sqft-seva-campaign', label: 'Square foot seva', seva: 'Square foot seva' },
};
router.post('/:ref/contribution-link', allow(...REVIEW), async (req, res) => {
  try {
    const ref = String(req.params.ref);
    if (!UUID_RE.test(ref)) return res.status(404).json({ error: 'Record not found.' });
    const w = (await pool.query(`SELECT w.kind FROM ${wallSql(false)} WHERE w.ref = $1`, [ref])).rows[0];
    if (!w) return res.status(404).json({ error: 'Record not found.' });
    const page = CONTRIBUTE_PAGE[String(w.kind)];
    if (!page) return res.json({ url: null });
    const me = req.user?.userId;
    if (req.user?.role !== 'caller' || !me) return res.json({ url: page.url, tracked: false });

    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      // One link per caller per page, even if two clicks arrive together.
      await conn.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`wall-contribute:${me}:${page.path}`]);
      const own = (await conn.query(
        `SELECT id, url FROM crm_links
          WHERE active AND owner_user_id = $1 AND utm_campaign IS NOT NULL AND url ILIKE $2
          ORDER BY use_count DESC, created_at LIMIT 1`,
        [me, `%/${page.path}%`]
      )).rows[0];
      let link = own as { id: string; url: string } | undefined;
      if (!link) {
        const code = await personalCode(conn, me, page.label);
        const u = new URL(page.url);
        u.searchParams.set('utm_source', 'call');
        u.searchParams.set('utm_medium', 'whatsapp');
        const url = withCampaign(u.toString(), code);
        link = (await conn.query(
          `INSERT INTO crm_links (label, url, site, seva_name, owner_user_id, sort_order, created_by, utm_source, utm_medium, utm_campaign)
           VALUES ($1, $2, 'hkmv', $3, $4, 500, $4, 'call', 'whatsapp', $5) RETURNING id, url`,
          [page.label, url, page.seva, me, code]
        )).rows[0];
      }
      await conn.query(`UPDATE crm_links SET use_count = use_count + 1, last_used_at = NOW() WHERE id = $1`, [link!.id]);
      await conn.query('COMMIT');
      res.json({ url: link!.url, tracked: true });
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('seva-wall contribution-link error:', (err as Error).message);
    res.status(500).json({ error: 'Could not make the link.' });
  }
});

router.post('/:ref/approve', allow(...REVIEW), async (req, res) => {
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const row = (
      await pool.query(
        `SELECT i.id, i.status, i.donor_name, i.honoree_name, i.phone, d.phone AS devotee_phone
           FROM seva_wall_items i JOIN devotees d ON d.user_id = i.created_by
          WHERE i.id = $1`,
        [item.id]
      )
    ).rows[0];
    if (!row) return res.status(409).json({ error: 'Only a brick added by a devotee is approved this way.' });
    if (row.status !== 'in_review') {
      return res.status(409).json({ error: 'Only a brick whose picture is waiting for review can be approved.' });
    }
    const moved = await pool.query(
      `UPDATE seva_wall_items
          SET status = 'sent', sent_at = NOW(), sent_by = $2, reviewed_by = $2, reviewed_at = NOW(),
              review_note = NULL, awaiting_reply_at = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'in_review' RETURNING id`,
      [item.id, req.user?.userId ?? null]
    );
    if (!moved.rowCount) return res.status(409).json({ error: 'That brick was just handled by someone else.' });
    await logEvent(pool, item.id, 'approved', req.user?.userId);

    // Tell the devotee. Never fatal: the approval stands.
    let whatsapp: 'sent' | 'not_configured' | 'failed' = 'failed';
    try {
      const pic = (
        await pool.query(
          `SELECT mime, data, r2_key FROM seva_wall_pictures WHERE item_id = $1 AND state = 'current' ORDER BY uploaded_at DESC LIMIT 1`,
          [item.id]
        )
      ).rows[0];
      const bytes: Buffer | null = pic ? (pic.r2_key ? await getObject(pic.r2_key) : pic.data) : null;
      if (bytes) {
        const values = [row.honoree_name || row.donor_name || '', row.donor_name || '', row.phone || ''];
        const out = await sendBrickToDevotee({
          devoteePhone: String(row.devotee_phone),
          honoree: values[0],
          donorName: values[1],
          donorPhone: values[2],
          image: { bytes, mime: pic.mime },
        });
        if (out.ok) {
          whatsapp = 'sent';
          await pool.query(`UPDATE seva_wall_items SET devotee_notified_at = NOW() WHERE id = $1`, [item.id]);
        } else {
          whatsapp = out.reason === 'not_configured' ? 'not_configured' : 'failed';
          if (out.reason !== 'not_configured') console.error('seva-wall devotee WhatsApp:', out.reason, out.detail ?? '');
        }
        // Keep it in the devotee's WhatsApp chat in DRM, sent or refused (not when WhatsApp is not set up).
        if (out.ok || out.reason !== 'not_configured') {
          const name = process.env.FLAXXA_BRICK_TEMPLATE || null;
          const tpl = name ? (await chatTemplates().catch(() => [])).find((t) => t.name === name) : null;
          const body = tpl?.body
            ? tpl.body.replace(/\{\{(\d+)\}\}/g, (_m, n) => values[Number(n) - 1] || '-')
            : `Brick approved: ${values[0] || '-'}\nDonor: ${values[1] || '-'} ${values[2]}`.trim();
          const ext = pic.mime === 'image/png' ? 'png' : pic.mime === 'image/webp' ? 'webp' : 'jpg';
          await recordSentElsewhere(String(row.devotee_phone), req.user?.userId ?? null, {
            templateName: name,
            body,
            image: { bytes, mime: pic.mime, filename: `brick.${ext}` },
            wamid: out.ok ? out.wamid : null,
            error: out.ok ? undefined : `WhatsApp did not take it: ${out.detail ?? out.reason}`,
          });
        }
      }
    } catch (e) {
      console.error('seva-wall devotee WhatsApp error:', (e as Error).message);
    }
    res.json({ ref: String(req.params.ref), status: 'sent', whatsapp });
  } catch (err) {
    console.error('seva-wall approve error:', (err as Error).message);
    res.status(500).json({ error: 'Could not approve it.' });
  }
});

// The picture is not good enough. The brick goes back to the printer with the
// reason - at the top of their list - and the picture is kept, marked sent back,
// not deleted. A new picture starts a fresh round of calling, so the "called"
// mark is cleared; the events table still has that it happened.
router.post('/:ref/send-back', allow(...REVIEW), async (req, res) => {
  const note = String(req.body?.note ?? '').trim().slice(0, 300);
  if (!note) return res.status(400).json({ error: 'Say what is wrong, so the printer knows what to fix.' });
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const moved = await client.query(
        `UPDATE seva_wall_items
            SET status = 'needs_reprint', review_note = $2, reviewed_by = $3, reviewed_at = NOW(), awaiting_reply_at = NULL,
                called_at = NULL, called_by = NULL, call_attempts = 0, whatsapp_sent_at = NULL, whatsapp_sent_by = NULL, last_call_outcome = NULL,
                last_call_note = NULL, last_call_at = NULL, follow_up_on = NULL, follow_up_by = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'in_review'
          RETURNING id`,
        [item.id, note, req.user?.userId ?? null]
      );
      if (!moved.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Only a brick that is in review can be sent back.' });
      }
      await client.query(
        `UPDATE seva_wall_pictures SET state = 'sent_back', sent_back_note = $2
          WHERE item_id = $1 AND state = 'current'`,
        [item.id, note]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    await logEvent(pool, item.id, 'sent_back', req.user?.userId, note);
    res.json({ ref: String(req.params.ref), status: 'needs_reprint' });
  } catch (err) {
    console.error('seva-wall send-back error:', (err as Error).message);
    res.status(500).json({ error: 'Could not send it back.' });
  }
});

// THE CONVERSATION ON A BRICK. The reason a brick was sent back is its first
// message; after that the printer can ask what they do not understand ("is the
// name this or that?") and a caller or an admin can answer, so the picture comes
// right without a phone call. It is kept in the events table, shown on the brick
// to everyone who can see the brick, and never holds a phone number or an amount.
const TALK: UserRole[] = ['admin', 'caller', 'brick_printer'];

/**
 * Whether this role may see this brick at all - the statuses its tables show. A
 * caller also sees a brick the printer has asked about, because the answer is theirs.
 */
const SEES: Record<string, string[] | null> = {
  brick_printer: ['to_print', 'needs_reprint', 'in_review'],
  caller: ['in_review', 'sent'],
};
const canSee = (role: string, item: { status: string; awaiting_reply_at: Date | string | null }) => {
  const allowed = SEES[role];
  return !allowed || allowed.includes(item.status) || (role === 'caller' && !!item.awaiting_reply_at);
};

/** A bell notification for the callers and the admin: the printer is waiting for an answer. */
async function raiseQuestion(itemId: string, question: string) {
  try {
    const w = await pool.query(`SELECT w.donor_name, w.phone FROM ${wallSql(false)} WHERE w.item_id = $1`, [itemId]);
    const row = w.rows[0];
    const phone = String(row?.phone ?? '').replace(/\D/g, '').slice(-10);
    await notify({
      kind: 'seva_wall',
      title: `Printer question about ${row?.donor_name ?? 'a brick'}`,
      body: question.slice(0, 200),
      link: row?.donor_name ? `/seva-wall?search=${encodeURIComponent(row.donor_name)}` : '/seva-wall',
      phone: phone.length === 10 ? phone : null,
      refKey: `swq:${itemId}:${Date.now()}`,
    });
  } catch (e) {
    console.error('seva-wall question notification failed (non-fatal):', (e as Error).message);
  }
}

async function threadOf(itemId: string) {
  const r = await pool.query(
    `SELECT e.id, e.action, e.note, e.at, u.name AS by_name, u.role AS by_role
       FROM seva_wall_events e LEFT JOIN users u ON u.id = e.by_user
      WHERE e.item_id = $1 AND e.action IN ('sent_back', 'message')
      ORDER BY e.at, e.id`,
    [itemId]
  );
  return r.rows.map((m) => ({
    id: String(m.id),
    kind: m.action === 'sent_back' ? 'sent_back' : 'message',
    note: m.note as string | null,
    at: m.at as string,
    by_name: (m.by_name as string | null) ?? 'Someone',
    by_role: (m.by_role as string | null) ?? null,
  }));
}

router.get('/:ref/messages', allow(...LOOK), async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.params.ref))) return res.json({ messages: [] });
    const r = await pool.query('SELECT id, status, awaiting_reply_at FROM seva_wall_items WHERE id = $1 OR donation_id = $1', [String(req.params.ref)]);
    const item = r.rows[0];
    if (!item) return res.json({ messages: [] });
    if (!canSee(req.user!.role, item)) return notFound(res);
    res.json({ messages: await threadOf(item.id) });
  } catch (err) {
    console.error('seva-wall messages error:', (err as Error).message);
    res.status(500).json({ error: 'Could not load the messages.' });
  }
});

router.post('/:ref/messages', allow(...TALK), async (req, res) => {
  const note = String(req.body?.note ?? '').trim().slice(0, 500);
  if (!note) return res.status(400).json({ error: 'Write your message first.' });
  try {
    const item = await itemFor(String(req.params.ref));
    if (!item) return notFound(res);
    if (!canSee(req.user!.role, item)) return notFound(res);
    await logEvent(pool, item.id, 'message', req.user?.userId, note);

    // The printer asks. An admin working the print list (who can upload a picture
    // like the printer) asks too, by writing from there: `ask`.
    const asking = req.user!.role === 'brick_printer' || (req.user!.role === 'admin' && req.body?.ask === true);
    if (asking) {
      // A question about a brick that is waiting for the printer goes to the callers'
      // table until it is answered. A note on a picture already in review is only a note.
      if (item.status === 'to_print' || item.status === 'needs_reprint') {
        await pool.query('UPDATE seva_wall_items SET awaiting_reply_at = NOW(), updated_at = NOW() WHERE id = $1', [item.id]);
        await raiseQuestion(item.id, note);
      }
    } else if (item.awaiting_reply_at) {
      // Answered: it goes back to the printer's list with the answer on it.
      await pool.query('UPDATE seva_wall_items SET awaiting_reply_at = NULL, updated_at = NOW() WHERE id = $1', [item.id]);
    }
    res.status(201).json({ messages: await threadOf(item.id) });
  } catch (err) {
    console.error('seva-wall message error:', (err as Error).message);
    res.status(500).json({ error: 'Could not send the message.' });
  }
});

/**
 * What the public share page needs for a token: the name on the brick, the seva,
 * and the current picture - and nothing that identifies the donor beyond that
 * (no phone, amount or receipt). Null unless the brick has a current picture and
 * is waiting for, or past, review: a brick sent back or not yet printed has
 * nothing to show.
 */
export async function brickByToken(token: string) {
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  const r = await pool.query(
    `SELECT w.donor_name, w.honoree_name, w.kind, pic.mime, pic.data, pic.r2_key
       FROM ${wallSql(false)}
       JOIN LATERAL (
         SELECT sp.mime, sp.data, sp.r2_key FROM seva_wall_pictures sp
          WHERE sp.item_id = w.item_id AND sp.state = 'current'
          ORDER BY sp.uploaded_at DESC LIMIT 1
       ) pic ON TRUE
      WHERE w.share_token = $1 AND w.status IN ('in_review', 'sent')`,
    [token]
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    name: String(row.honoree_name || row.donor_name || ''),
    kind: String(row.kind),
    mime: String(row.mime),
    load: async (): Promise<Buffer | null> => (row.r2_key ? getObject(row.r2_key) : (row.data as Buffer | null)),
  };
}

export default router;
