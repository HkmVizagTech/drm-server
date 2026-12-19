// Omni Suite (omniosuite.com) - the WhatsApp provider the temple moved to from Flaxxa.
//
// One secret API key (OMNIO_API_KEY) as a Bearer token. A message is sent with POST /v1/whatsapp/messages:
//   { to: "+91...", type: "template", template: { name: <slug>, variables: [...], header?: { media: { url | id } } } }
// or, inside the donor's 24-hour window, { type: "text", text: { body } } / { type: "image", image: { media, caption } }.
// Omni's template "slug" is the Meta name with dots for underscores (otp -> otp, brick_thank_you -> brick.thank.you).
// Settings: OMNIO_API_KEY (required), OMNIO_BASE_URL (default https://omniosuite.com/api/v1), OMNIO_FROM (optional:
// which connected number to send from; omitted = the project default).

import type { WaProvider, SendResult, TemplateInfo } from './whatsappChat';

const base = () => (process.env.OMNIO_BASE_URL || 'https://omniosuite.com/api/v1').replace(/\/+$/, '');
export const omniConfigured = (): boolean => !!process.env.OMNIO_API_KEY;
/** True when the main number runs on Omni Suite (OMNIO_API_KEY set). WA_PROVIDER=flaxxa forces the old route back. */
export const useOmni = (): boolean => omniConfigured() && process.env.WA_PROVIDER !== 'flaxxa';
const auth = () => ({ Authorization: `Bearer ${process.env.OMNIO_API_KEY}` });
const plus = (to: string) => `+${to.replace(/\D/g, '')}`;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Omni allows a number of calls a minute per key (120 on Pay as you go, 300 Growth, 1,000 Scale, more when their
// staff raise it). Calls are paced inside this process: sending keeps up to OMNIO_RATE_PER_MIN a minute (110 unless
// set - set it to about 90% of the key's limit), delivery-status polling (low priority) only a tenth of that (at least
// 50), so a big send is never starved by the tick poller.
// A 429 waits for Retry-After and tries again rather than failing the message.
const stamps: number[] = [];
const ratePerMin = () => Math.min(20000, Math.max(20, Math.floor(Number(process.env.OMNIO_RATE_PER_MIN)) || 110));
async function acquire(low: boolean): Promise<void> {
  const rate = ratePerMin();
  const limit = low ? Math.min(rate, Math.max(50, Math.round(rate / 10))) : rate;
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
    if (stamps.length < limit) { stamps.push(now); return; }
    await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(100, 60_000 - (now - stamps[0])))));
  }
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown, timeout = 20000): Promise<{ status: number; body: Json }> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const low = method === 'GET' && path.startsWith('/messages/');
  for (let attempt = 0; ; attempt++) {
    await acquire(low);
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { ...auth(), Accept: 'application/json', ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? (isForm ? (body as FormData) : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    if (res.status === 429 && attempt < 4) {
      const wait = Math.min(30, Math.max(1, Number(res.headers.get('retry-after')) || 5));
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
  }
}

function errorText(status: number, b: Json): string {
  const e = b?.error;
  const msg = (typeof e === 'string' ? e : e?.message) || b?.message || '';
  const code = typeof e === 'object' && e?.code ? `${e.code}: ` : '';
  return `${code}${msg || `HTTP ${status}`}`.slice(0, 200);
}

function sendResult(status: number, b: Json): SendResult {
  const d = b?.data;
  if (status >= 200 && status < 300 && d?.id) {
    const wamid = d.wamid ?? d.provider_message_id ?? d.external_id ?? d.message_id ?? null;
    return { ok: true, providerMsgId: String(d.id), wamid: wamid ? String(wamid) : null };
  }
  return { ok: false, reason: 'rejected', detail: errorText(status, b) };
}

async function send(payload: Json, timeout = 20000): Promise<SendResult> {
  if (!omniConfigured()) return { ok: false, reason: 'not_configured', detail: 'OMNIO_API_KEY is not set' };
  if (process.env.OMNIO_FROM) payload.from = process.env.OMNIO_FROM;
  try {
    const r = await call('POST', '/whatsapp/messages', payload, timeout);
    return sendResult(r.status, r.body);
  } catch (e) {
    return { ok: false, reason: 'failed', detail: (e as Error).message };
  }
}

/** Upload a file once; Omni answers a reusable id, or a hosted link for a managed number. */
async function upload(file: { bytes: Buffer; mime: string; filename: string }): Promise<{ id?: string; url?: string } | { error: string }> {
  try {
    const form = new FormData();
    if (process.env.OMNIO_FROM) form.append('from', process.env.OMNIO_FROM);
    form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.filename);
    const r = await call('POST', '/whatsapp/media', form, 60000);
    const d = r.body?.data;
    if (r.status >= 200 && r.status < 300 && (d?.id || d?.url || d?.link)) return d.id ? { id: String(d.id) } : { url: String(d.url ?? d.link) };
    return { error: errorText(r.status, r.body) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/* ---------------------------------------------------------------- templates */

interface OmniTemplate { slug: string; display_name: string; locale: string; variables: string[]; body: string; header: 'IMAGE' | 'VIDEO' | 'DOCUMENT' | null }
let tplCache: { at: number; list: OmniTemplate[] } | null = null;

let tplLoading: Promise<OmniTemplate[]> | null = null;
let slugCache: { at: number; rows: { slug: string; display_name: string }[] } | null = null;
let slugLoading: Promise<{ slug: string; display_name: string }[]> | null = null;

/** Just the slugs and names (one call), for turning a stored template name into its slug. Concurrent senders share one load. */
async function loadSlugs(): Promise<{ slug: string; display_name: string }[]> {
  if (slugCache && Date.now() - slugCache.at < 10 * 60 * 1000) return slugCache.rows;
  if (tplCache && Date.now() - tplCache.at < 10 * 60 * 1000) return tplCache.list;
  if (!slugLoading) {
    slugLoading = (async () => {
      const r = await call('GET', '/templates?limit=500', undefined, 30000);
      const rows = (Array.isArray(r.body?.data) ? r.body.data : []).map((t: Json) => ({ slug: String(t.slug), display_name: String(t.display_name ?? t.slug) }));
      if (!rows.length) throw new Error('no templates');
      slugCache = { at: Date.now(), rows };
      return rows;
    })().finally(() => { slugLoading = null; });
  }
  return slugLoading;
}

/** Templates with their wording. Concurrent callers share one load (it is over a hundred calls). */
function loadTemplates(force = false): Promise<OmniTemplate[]> {
  if (!force && tplCache && Date.now() - tplCache.at < 10 * 60 * 1000) return Promise.resolve(tplCache.list);
  if (!tplLoading) tplLoading = loadTemplatesNow().finally(() => { tplLoading = null; });
  return tplLoading;
}

async function loadTemplatesNow(): Promise<OmniTemplate[]> {
  const r = await call('GET', '/templates?limit=500', undefined, 30000);
  const rows: Json[] = Array.isArray(r.body?.data) ? r.body.data : [];
  const live = rows.filter((t) => t.status === 'active' && (t.channels ?? ['whatsapp']).includes('whatsapp'));
  const out: OmniTemplate[] = [];
  // The list has no wording; each template's own page does. A few at a time so Omni is not hammered.
  for (let i = 0; i < live.length; i += 8) {
    await Promise.all(
      live.slice(i, i + 8).map(async (t) => {
        let body = '';
        let header: OmniTemplate['header'] = null;
        try {
          const d = (await call('GET', `/templates/${encodeURIComponent(t.slug)}`)).body?.data;
          const v = (d?.versions ?? []).find((x: Json) => x.channel === 'whatsapp' && x.is_current) ?? (d?.versions ?? []).find((x: Json) => x.channel === 'whatsapp');
          body = String(v?.body ?? v?.content?.body ?? '');
          const ht = String(v?.content?.header?.type ?? '').toUpperCase();
          if (ht === 'IMAGE' || ht === 'VIDEO' || ht === 'DOCUMENT') header = ht;
        } catch { /* listed without wording - still sendable */ }
        out.push({ slug: String(t.slug), display_name: String(t.display_name ?? t.slug), locale: String(t.default_locale ?? 'en'), variables: (t.variables ?? []).map(String), body, header });
      })
    );
  }
  tplCache = { at: Date.now(), list: out };
  return out;
}

/** The slug for a name DRM has stored: the slug itself, the Meta name (underscores), or its dotted form. */
export async function resolveSlug(name: string): Promise<string> {
  const want = name.trim();
  try {
    const list = await loadSlugs();
    const hit = list.find((t) => t.slug === want) ?? list.find((t) => t.display_name === want) ?? list.find((t) => t.slug === want.replace(/_/g, '.'));
    if (hit) return hit.slug;
  } catch { /* fall through */ }
  return want.replace(/_/g, '.');
}

/* -------------------------------------------------------------------- ticks */

/** Omni keeps each message's own delivery log: GET /messages/{id} -> status, delivered_at, read_at, failure_reason. */
export async function messageStatus(id: string): Promise<{ status: 'queued' | 'sent' | 'delivered' | 'read' | 'failed'; at: Date; reason: string | null } | null> {
  try {
    const r = await call('GET', `/messages/${encodeURIComponent(id)}`, undefined, 15000);
    const d = r.body?.data;
    if (r.status !== 200 || !d?.status) return null;
    const st = String(d.status).toLowerCase();
    const status = st === 'read' ? 'read' : st === 'delivered' ? 'delivered' : st === 'failed' ? 'failed' : st === 'queued' ? 'queued' : 'sent';
    const when = d.read_at ?? d.delivered_at ?? d.failed_at ?? d.sent_at;
    return { status, at: when ? new Date(when) : new Date(), reason: (d.failure_reason || d.error?.message || d.failure_code || null) as string | null };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ provider */

const variablesOf = (params: string[]) => params.map((p) => String(p));

export const omniProvider: WaProvider = {
  name: 'omni',
  configured: omniConfigured,

  sendText: (to, text) => send({ to: plus(to), type: 'text', text: { body: text } }),

  async sendMedia(to, file, caption) {
    if (file.kind === 'audio') {
      const up = await upload(file);
      if ('error' in up) return { ok: false, reason: 'failed', detail: up.error };
      return send({ to: plus(to), type: 'audio', audio: { media: up } }, 30000);
    }
    const up = await upload(file);
    if ('error' in up) return { ok: false, reason: 'failed', detail: up.error };
    const obj: Json = { media: up };
    if (caption) obj.caption = caption;
    if (file.kind === 'document') obj.filename = file.filename;
    return send({ to: plus(to), type: file.kind, [file.kind]: obj }, 30000);
  },

  async sendTemplate(to, name, _language, params) {
    const slug = await resolveSlug(name);
    return send({ to: plus(to), type: 'template', template: { name: slug, ...(params.length ? { variables: variablesOf(params) } : {}) } });
  },

  async sendTemplateWithLink(to, name, _language, params, header) {
    const slug = await resolveSlug(name);
    const media: Json = { url: header.link };
    if (header.kind === 'document' && header.filename) media.filename = header.filename;
    return send({ to: plus(to), type: 'template', template: { name: slug, ...(params.length ? { variables: variablesOf(params) } : {}), header: { media } } }, 30000);
  },

  async sendTemplateWithMedia(to, name, _language, params, file) {
    const up = await upload(file);
    if ('error' in up) return { ok: false, reason: 'failed', detail: up.error };
    const slug = await resolveSlug(name);
    const media: Json = { ...up };
    if (file.mime === 'application/pdf') media.filename = file.filename;
    return send({ to: plus(to), type: 'template', template: { name: slug, ...(params.length ? { variables: variablesOf(params) } : {}), header: { media } } }, 60000);
  },

  async listTemplates(): Promise<TemplateInfo[]> {
    if (!omniConfigured()) return [];
    const list = await loadTemplates(true);
    return list
      .map((t) => {
        const nums = [...t.body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
        const paramCount = nums.length ? Math.max(...nums) : t.variables.filter((v) => /^\d+$/.test(v)).length;
        // The Meta name (underscores), not Omni's slug: it is what DRM has always stored and what Flaxxa expects, so saved
        // campaigns, settings and a switch back to Flaxxa all keep working. Sending turns it into the slug (resolveSlug).
        return { name: t.display_name, language: t.locale, body: t.body, paramCount, header: t.header };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  async messageError(providerMsgId) {
    const m = await messageStatus(providerMsgId);
    return m?.status === 'failed' ? m.reason || 'WhatsApp could not deliver this message' : null;
  },
};

/** Sign-in code: Omni's authentication template takes just the code (variables: ["123456"]). */
export async function omniSendOtp(phone10: string, code: string): Promise<void> {
  const r = await send({ to: plus(`91${phone10}`), type: 'template', template: { name: await resolveSlug(process.env.OMNIO_OTP_TEMPLATE || process.env.FLAXXA_OTP_TEMPLATE || 'otp'), variables: [code] } });
  if (!r.ok) {
    console.error(`WhatsApp OTP rejected for ${phone10}: ${r.detail}`);
    throw new Error('WhatsApp did not accept the OTP message');
  }
}
