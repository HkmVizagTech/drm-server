// Events Omni POSTs to DRM (see the /omni webhook in routes/waChat.ts).

import { createHmac, timingSafeEqual } from 'crypto';
import pool from '../db/pool';

/** X-Omnio-Signature: t=<ts>,v1=<hex>. hex(HMAC_SHA256(secret, t + "." + rawBody)), and t within 5 minutes. */
export function omniSignatureOk(header: string, raw: Buffer, secret: string, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(',').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  const v1 = String(parts.v1 ?? '');
  if (!t || !v1 || Math.abs(now / 1000 - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  const a = Buffer.from(want);
  const b = Buffer.from(v1);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function ingestOmni(_body: unknown, rawText: string): Promise<{ stored: boolean }> {
  await pool.query(`INSERT INTO wa_omni_events (body) VALUES ($1)`, [rawText.slice(0, 20000)]);
  await pool.query(`DELETE FROM wa_omni_events WHERE id NOT IN (SELECT id FROM wa_omni_events ORDER BY id DESC LIMIT 300)`);
  return { stored: true };
}
