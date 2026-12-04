// Donor care (services/donorCare.ts): lists of donors to call, and the calls made. Admins and callers only.
//
//   GET  /runs                          campaign runs with messages held back by Meta (for the held list)
//   GET  /summary?run=                  the size of every list, for the cards at the top
//   GET  /:list?tab=&q=&run=            one tab of a list, with the counts of every tab
//   GET  /:list/:personId/brief         the donor on one screen: their gifts, names, past calls, their lead
//   GET  /:list/export.csv?run=         the whole list
//   POST /:list/:personId/call-start    the caller tapped Call: make sure the donor has a lead (see below)
//   POST /:list/:personId/call          save a call { outcome, note?, follow_up_on?, run? }
//
// A saved call is also written to the ordinary call log (lead_activities) against the donor's lead, so it counts in
// Team activity, My calls and the reports for the caller who made it. A donor with no lead gets one with the closed
// "Donor care" status (never in a queue or the follow-ups); a lead they already have is left exactly as it was -
// its status, owner, follow-up and notes. The phone app only keeps calls to numbers that are leads, which is why the
// lead is made when Call is tapped.

import { Router, Request, Response } from 'express';
import pool from '../db/pool';
import { authenticate, authorize } from '../middleware/auth';
import { upsertLead } from './crm';
import { careBrief, careCsv, careList, careSummary, heldRuns, LISTS, logCall, markCalling, OUTCOMES, TABS, type CareList, type CareTab, type Outcome } from '../services/donorCare';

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

const LIST_LABEL: Record<CareList, string> = { held: 'Meta held back', stopped: 'Stopped giving', gave_once: 'Gave once' };
const OUTCOME_LABEL: Record<Outcome, string> = {
  will_give: 'will give', gave: 'gave', no_answer: 'no answer', call_later: 'call later', not_interested: 'not interested', wrong_number: 'wrong number',
};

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

/** Put the call in the ordinary call log. Never fatal: the donor care record is already saved. */
async function trackCall(personId: string, list: CareList, outcome: Outcome, note: string | null, user: { userId?: string; role?: string } | undefined) {
  try {
    const leadId = await ensureCareLead(personId, list, user);
    if (!leadId) return;
    // Written straight to the call log rather than through logCallForLead: that one also moves the lead on (its
    // follow-up date, remarks, attempt count), and a donor care call must leave the donor's lead as it was.
    await pool.query(
      `INSERT INTO lead_activities (lead_id, user_id, kind, direction, disposition, connected, source, note)
       VALUES ($1, $2, 'call', 'outbound', $3, $4, 'manual', $5)`,
      [
        leadId,
        user?.userId ?? null,
        outcome === 'no_answer' ? 'donor_care_no_answer' : 'donor_care_answered',
        outcome !== 'no_answer',
        `Donor care (${LIST_LABEL[list]}): ${OUTCOME_LABEL[outcome]}${note ? ` - ${note}` : ''}`,
      ]
    );
  } catch (e) {
    console.error('donorCare call tracking failed (non-fatal):', (e as Error).message);
  }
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
    res.json({ run: run || null, lists: await careSummary(run) });
  } catch (e) {
    console.error('donorCare.summary error:', (e as Error).message);
    res.status(500).json({ error: 'Could not load the lists.' });
  }
});

router.get('/:list', async (req, res) => {
  try {
    const s = await scope(req, res, req.query.run);
    if (!s) return;
    const tab = (TABS.includes(String(req.query.tab) as CareTab) ? String(req.query.tab) : 'to_call') as CareTab;
    const q = String(req.query.q ?? '').slice(0, 80);
    const result = s.list === 'held' && !s.context
      ? { counts: { to_call: 0, later: 0, done: 0 }, donors: 0, given: 0, rows: [], total: 0 }
      : await careList(s.list, s.context, tab, q, req.user?.userId);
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
    res.send(await careCsv(s.list, s.context));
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

router.post('/:list/:personId/call', async (req, res) => {
  try {
    const s = await scope(req, res, req.body?.run);
    if (!s) return;
    if (s.list === 'held' && !s.context) return res.status(400).json({ error: 'Which campaign was this call for?' });
    const personId = String(req.params.personId);
    if (!UUID.test(personId)) return res.status(404).json({ error: 'Donor not found.' });
    const outcome = String(req.body?.outcome ?? '') as Outcome;
    if (!OUTCOMES.includes(outcome)) return res.status(400).json({ error: 'Choose how the call went.' });
    const note = String(req.body?.note ?? '').trim().slice(0, 500) || null;
    let followUp: string | null = null;
    if (outcome === 'call_later') {
      followUp = String(req.body?.follow_up_on ?? '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(followUp) || Number.isNaN(Date.parse(followUp))) {
        return res.status(400).json({ error: 'Pick the day to call back.' });
      }
    }
    const ok = await logCall(s.list, s.context, personId, outcome, note, followUp, req.user?.userId ?? null);
    if (!ok) return res.status(404).json({ error: 'Donor not found.' });
    await trackCall(personId, s.list, outcome, note, req.user);
    res.json({ ok: true });
  } catch (e) {
    console.error('donorCare.call error:', (e as Error).message);
    res.status(500).json({ error: 'Could not save the call.' });
  }
});

export default router;
