// Bulk WhatsApp sends from DRM (services/waBulkSend.ts). Admins only.
//
//   GET  /                     the sends, newest first, with their progress
//   POST /parse                { base64, filename } -> the sheets of an uploaded .xlsx / .csv, to pick the columns
//   POST /                     { name, template, language, recipients: [{ phone, name?, params[] }], file? } -> a send,
//                              ready but not sent. file is { base64, mime, filename } for a template with a picture.
//   GET  /:id                  one send's progress and why messages failed
//   POST /:id/test             { phones: [...] } send it to up to 5 of the office's own numbers first
//   POST /:id/start            send to the whole list (also resumes a paused send)
//   POST /:id/schedule         { at } (ISO time) send to the whole list by itself at that time
//   POST /:id/end-time         { at } nothing goes out after this time (omit/null to clear)
//   POST /:id/unschedule       back to ready
//   POST /:id/pause | /cancel
//   GET  /:id/failed.csv       the numbers that failed

import { Router } from 'express';
import { authenticate, authorize } from '../middleware/auth';
import { MAX_MEDIA_BYTES } from '../services/whatsappChat';
import { parseWorkbook, cellText } from '../utils/spreadsheet';
import {
  BulkError,
  cancelBulkSend,
  createBulkSend,
  failedCsv,
  getBulkSend,
  listBulkSends,
  pauseBulkSend,
  scheduleBulkSend,
  setBulkEnd,
  startBulkSend,
  unscheduleBulkSend,
  testBulkSend,
} from '../services/waBulkSend';

const router = Router();
router.use(authenticate, authorize('admin'));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(res: import('express').Response, e: unknown, what: string) {
  if (e instanceof BulkError) return res.status(e.status).json({ error: e.message });
  console.error(`waBulk.${what} error:`, (e as Error).message);
  res.status(500).json({ error: 'Something went wrong. Try again.' });
}

router.get('/', async (_req, res) => {
  try {
    res.json({ sends: await listBulkSends() });
  } catch (e) {
    fail(res, e, 'list');
  }
});

router.post('/parse', async (req, res) => {
  try {
    const b64 = String(req.body?.base64 ?? '');
    const filename = String(req.body?.filename ?? 'list.csv').slice(0, 200);
    if (!b64) return res.status(400).json({ error: 'No file received.' });
    const sheets = await parseWorkbook(Buffer.from(b64, 'base64'), filename);
    if (!sheets.length) return res.status(400).json({ error: 'That file has no rows.' });
    res.json({
      sheets: sheets.map((s) => ({ name: s.name, headers: s.headers, rows: s.rows.map((r) => s.headers.map((_, i) => cellText(r[i]))) })),
    });
  } catch (e) {
    console.error('waBulk.parse error:', (e as Error).message);
    res.status(400).json({ error: 'Could not read that file. Save it as .xlsx or .csv and try again.' });
  }
});

router.post('/', async (req, res) => {
  try {
    const f = req.body?.file;
    const b64 = f?.base64 ? String(f.base64) : '';
    if (b64.length > Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 8) return res.status(400).json({ error: 'That file is too large.' });
    const out = await createBulkSend(
      {
        name: String(req.body?.name ?? ''),
        template: String(req.body?.template ?? ''),
        language: req.body?.language ? String(req.body.language) : undefined,
        recipients: Array.isArray(req.body?.recipients) ? req.body.recipients : [],
        file: b64 ? { bytes: Buffer.from(b64, 'base64'), mime: String(f.mime ?? 'image/jpeg'), filename: String(f.filename ?? 'header').slice(0, 200) } : null,
      },
      req.user?.userId ?? null
    );
    res.status(201).json(out);
  } catch (e) {
    fail(res, e, 'create');
  }
});

router.get('/:id', async (req, res) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const s = await getBulkSend(req.params.id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(s);
  } catch (e) {
    fail(res, e, 'get');
  }
});

router.post('/:id/test', async (req, res) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const phones = (Array.isArray(req.body?.phones) ? req.body.phones : String(req.body?.phones ?? '').split(/[\s,]+/)).map(String).filter(Boolean);
    if (!phones.length) return res.status(400).json({ error: 'Type the numbers to try it on.' });
    res.json({ results: await testBulkSend(req.params.id, phones, req.user?.userId ?? null) });
  } catch (e) {
    fail(res, e, 'test');
  }
});

router.post('/:id/end-time', async (req, res) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const raw = req.body?.at;
    if (!(await setBulkEnd(req.params.id, raw ? new Date(String(raw)) : null))) return res.status(409).json({ error: 'This send has already finished.' });
    res.json(await getBulkSend(req.params.id));
  } catch (e) {
    fail(res, e, 'end-time');
  }
});

router.post('/:id/schedule', async (req, res) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const at = new Date(String(req.body?.at ?? ''));
    if (!(await scheduleBulkSend(req.params.id, at))) return res.status(409).json({ error: 'This send cannot be scheduled now.' });
    res.json(await getBulkSend(req.params.id));
  } catch (e) {
    fail(res, e, 'schedule');
  }
});

for (const [path, fn, msg] of [
  ['unschedule', unscheduleBulkSend, 'This send is not scheduled.'],
  ['start', startBulkSend, 'This send cannot be started now.'],
  ['pause', pauseBulkSend, 'This send is not sending.'],
  ['cancel', cancelBulkSend, 'This send has already finished.'],
] as const) {
  router.post(`/:id/${path}`, async (req, res) => {
    try {
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
      if (!(await fn(req.params.id))) return res.status(409).json({ error: msg });
      res.json(await getBulkSend(req.params.id));
    } catch (e) {
      fail(res, e, path);
    }
  });
}

router.get('/:id/failed.csv', async (req, res) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(await failedCsv(req.params.id));
  } catch (e) {
    fail(res, e, 'failed');
  }
});

export default router;
