// Donor care (services/donorCare.ts): lists of donors to call, and the calls made. Admins and callers only.
//
//   GET  /runs                          campaign runs with messages held back by Meta (for the held list)
//   GET  /summary?run=                  the size of every list, for the cards at the top
//   GET  /:list?tab=&q=&run=&site=&page=  one tab of a list, with the counts of every tab; site/page narrow it to
//                                       donors whose last gift came from there
//   GET  /:list/:personId/brief         the donor on one screen: their gifts, names, past calls, their lead
//   GET  /:list/export.csv?run=         the whole list
//   POST /:list/:personId/lead          the donor's lead id (made if they have none), for Send link / Send QR
//   POST /:list/:personId/call-start    the caller tapped Call: "being called" for the others, and the lead
//   POST /:list/:personId/call          save a call - THE SAME CALL AS EVERYWHERE ELSE in DRM:
//                                       { disposition, note?, next_follow_up_at?, reminder?, donated_amount?,
//                                         duration_seconds?, direction?, run? }
//
// ONE WAY OF CALLING. A donor care call is logged exactly as the calling screen logs one (logCallForLead, the
// same outcomes): a callback date puts the donor on Follow-ups on that day, a promise rings the reminder bell,
// "Donated now" with an amount records the money, an unanswered call follows the same retry rules, and the call
// counts in Team activity and My calls. Donor care then only remembers which tab the donor belongs in.
// A donor with no lead gets one with the closed "Donor care" status first (never in a calling queue by itself).

import { Router, Request, Response } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { logCallForLead, upsertLead } from './crm';
import { careBrief, careCsv, careList, careResults, careSummary, heldRuns, LISTS, logCall, markCalling, outcomeFor, TABS, type CareList, type CareTab } from '../services/donorCare';

const router = Router();
router.use(authenticate, authorize('admin', 'caller'));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The list and its context (the campaign run for "held", '' for the others), or an error already sent. */
async function scope(req: Request, res: Response, run: unknown): Promise<{ list: CareList; context: string } | null> {
  const list = String(req.params.list) as CareList;
  if (!LISTS.includes(list)) {
    res.status(404).json({ error: 'No such list.' });
    return null;
  }
  if (list !== 'held') return { list, context: '' };
  let context = String(run ?? '').trim().slice(0, 200);
  if (!context) context = (await heldRuns())[0]?.run ?? '';
  return { list, context };
}

/** The site / page filter from the query, lower-cased (the service checks the characters). */
const sourceOf = (q: Record<string, unknown>) => ({
  site: String(q.site ?? '').trim().toLowerCase() || undefined,
  page: String(q.page ?? '').trim().toLowerCase() || undefined,
  min: Number(q.min) > 0 ? Number(q.min) : undefined,
  max: Number(q.max) > 0 ? Number(q.max) : undefined,
});

const LIST_LABEL: Record<CareList, string> = { held: 'Meta held back', stopped: 'Stopped giving', gave_once: 'Gave once' };
/** The donor's lead, made with the closed "Donor care" status when they have none. Null without a usable number. */
async function ensureCareLead(personId: string, list: CareList, user: { userId?: string; role?: string } | undefined): Promise<string | null> {
  const p = (await pool.query(`SELECT name, phone FROM people WHERE id = $1`, [personId])).rows[0];
  const phone = String(p?.phone ?? '').replace(/\D/g, '').slice(-10);
  if (!p || phone.length !== 10) return null;
  const { lead } = await upsertLead(
    {
      phone,
      name: p.name,
      source_detail: `Donor care - ${LIST_LABEL[list]}`,
      status: 'donor_care',
      // A caller's own calls belong to them, as on the Seva wall; an admin's leave it free.
      assigned_to: user?.role === 'caller' ? user.userId ?? null : null,
      tags: ['donor_care'],
    },
    user?.userId ?? null
  );
  return String(lead.id);
}

router.get('/runs', async (_req, res) => {
  try {
    res.json({ runs: await heldRuns() });
  } catch (e) {
    console.error('donorCare.runs error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the campaigns.' });
  }
});

router.get('/summary', async (req, res) => {
  try {
    const run = String(req.query.run ?? '').trim().slice(0, 200) || (await heldRuns())[0]?.run || '';
    res.json({ run: run || null, lists: await careSummary(run, sourceOf(req.query)) });
  } catch (e) {
    console.error('donorCare.summary error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the lists.' });
  }
});

// What the calls brought in: gifts in the 14 days after each connected call. Before "/:list" so "results" is not read as a list.
router.get('/results', async (req, res) => {
  try {
    res.json(await careResults(Number(req.query.days) || 30));
  } catch (e) {
    console.error('donorCare.results error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the results.' });
  }
});

router.get('/:list', async (req, res) => {
  try {
    const s = await scope(req, res, req.query.run);
    if (!s) return;
    const tab = (TABS.includes(String(req.query.tab) as CareTab) ? String(req.query.tab) : 'to_call') as CareTab;
    const q = String(req.query.q ?? '').slice(0, 80);
    const result = s.list === 'held' && !s.context
      ? { counts: { to_call: 0, later: 0, done: 0 }, donors: 0, given: 0, rows: [], total: 0, sources: [] }
      : await careList(s.list, s.context, tab, q, req.user?.userId, sourceOf(req.query));
    res.json({ ...result, run: s.list === 'held' ? s.context : null });
  } catch (e) {
    console.error('donorCare.list error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the list.' });
  }
});

router.get('/:list/export.csv', async (req, res) => {
  try {
    const s = await scope(req, res, req.query.run);
    if (!s) return;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(await careCsv(s.list, s.context, sourceOf(req.query)));
  } catch (e) {
    console.error('donorCare.export error:', (e as Error).message);
    res.status(500).json({ error: 'Could not make the file.' });
  }
});

router.get('/:list/:personId/brief', async (req, res) => {
  try {
    const personId = String(req.params.personId);
    if (!LISTS.includes(String(req.params.list) as CareList) || !UUID.test(personId)) return res.status(404).json({ error: 'Donor not found.' });
    const brief = await careBrief(personId);
    if (!brief) return res.status(404).json({ error: 'Donor not found.' });
    res.json(brief);
  } catch (e) {
    console.error('donorCare.brief error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the donor.' });
  }
});

router.post('/:list/:personId/call-start', async (req, res) => {
  try {
    const list = String(req.params.list) as CareList;
    const personId = String(req.params.personId);
    if (!LISTS.includes(list) || !UUID.test(personId)) return res.json({ ok: false });
    // Shown to other callers as "Being called by ..." for a few minutes, so two people do not ring the same donor.
    if (req.user?.userId) {
      const me = (await pool.query(`SELECT name FROM users WHERE id = $1`, [req.user.userId])).rows[0];
      markCalling(personId, req.user.userId, me?.name || 'another caller');
    }
    res.json({ ok: !!(await ensureCareLead(personId, list, req.user)) });
  } catch (e) {
    console.error('donorCare call-start failed (non-fatal):', (e as Error).message);
    res.json({ ok: false });
  }
});

router.post('/:list/:personId/lead', async (req, res) => {
  try {
    const list = String(req.params.list) as CareList;
    const personId = String(req.params.personId);
    if (!LISTS.includes(list) || !UUID.test(personId)) return res.status(404).json({ error: 'Donor not found.' });
    const leadId = await ensureCareLead(personId, list, req.user);
    if (!leadId) return res.status(400).json({ error: 'This donor has no mobile number to call.' });
    res.json({ lead_id: leadId });
  } catch (e) {
    console.error('donorCare.lead error:', (e as Error).message);
    res.status(500).json({ error: 'Could not open the donor.' });
  }
});

router.post('/:list/:personId/call', async (req, res) => {
  try {
    const s = await scope(req, res, req.body?.run);
    if (!s) return;
    if (s.list === 'held' && !s.context) return res.status(400).json({ error: 'Which campaign was this call for?' });
    const personId = String(req.params.personId);
    if (!UUID.test(personId)) return res.status(404).json({ error: 'Donor not found.' });
    const disposition = String(req.body?.disposition ?? '').slice(0, 30);
    const d = (await pool.query(`SELECT slug, counts_connected, suggests_status FROM crm_dispositions WHERE slug = $1 AND active`, [disposition])).rows[0];
    if (!d) return res.status(400).json({ error: 'Choose how the call went.' });
    const leadId = await ensureCareLead(personId, s.list, req.user);
    if (!leadId) return res.status(400).json({ error: 'This donor has no mobile number to call.' });

    // The ordinary call: everything the calling screen's outcome does (follow-up, promise, money, retries).
    const { run: _run, ...body } = (req.body ?? {}) as Record<string, unknown>;
    const logged = await logCallForLead(leadId, { ...body, disposition }, req.user ? { userId: req.user.userId, role: req.user.role } : null);
    const lead = logged.lead as { next_follow_up_at?: string | Date | null; auto_closed?: boolean; unanswered_streak?: number };

    // Which tab the donor now belongs in, and the day they come back, from what the call did.
    const outcome = outcomeFor(d.slug, d.counts_connected, d.suggests_status);
    const backOn = lead.next_follow_up_at && (outcome === 'call_later' || outcome === 'will_give')
      ? (await pool.query(`SELECT to_char($1::timestamptz, 'YYYY-MM-DD') AS day`, [lead.next_follow_up_at])).rows[0].day
      : null;
    const note = String(req.body?.note ?? '').trim().slice(0, 500) || null;
    await logCall(s.list, s.context, personId, outcome, note, backOn, req.user?.userId ?? null, d.slug);
    res.json({ ok: true, outcome, follow_up_on: backOn, auto_closed: !!lead.auto_closed, unanswered_streak: lead.unanswered_streak ?? null });
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status) return res.status(status).json({ error: (e as Error).message });
    console.error('donorCare.call error:', (e as Error).message);
    res.status(500).json({ error: 'Could not save the call.' });
  }
});

export default router;
