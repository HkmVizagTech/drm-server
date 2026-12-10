// Delivered / read ticks for messages sent through Omni. Omni records them on each message's delivery log, so DRM asks
// for the ones still open instead of waiting for a callback: new messages every round, older ones less and less often
// (a message nobody opens stays "delivered" and is looked at only every half hour, then not at all after 3 days).

import pool from '../db/pool';
import { applyStatus } from './whatsappChat';
import { messageStatus, useOmni } from './omni';

const EVERY_MS = 20_000;
const PER_ROUND = 120;
const PARALLEL = 10;
const MAX_AGE_H = 72;
const lastLook = new Map<string, number>();

/** How long to leave a message alone, by how old it is. */
const gapFor = (ageMs: number) => (ageMs < 10 * 60_000 ? 0 : ageMs < 2 * 3600_000 ? 5 * 60_000 : 30 * 60_000);

export async function pollOmniTicks(now = Date.now()): Promise<number> {
  if (!useOmni()) return 0;
  const rows = (
    await pool.query(
      `SELECT id, provider_msg_id, created_at FROM wa_messages
        WHERE direction = 'outbound' AND channel = 'flaxxa' AND status IN ('queued','sent','delivered')
          AND provider_msg_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-' AND created_at > NOW() - make_interval(hours => $1::int)
        ORDER BY created_at DESC LIMIT 2000`,
      [MAX_AGE_H]
    )
  ).rows as { id: string; provider_msg_id: string; created_at: Date }[];
  const due = rows.filter((r) => now - (lastLook.get(r.id) ?? 0) >= gapFor(now - new Date(r.created_at).getTime())).slice(0, PER_ROUND);
  let changed = 0;
  for (let i = 0; i < due.length; i += PARALLEL) {
    await Promise.all(
      due.slice(i, i + PARALLEL).map(async (r) => {
        lastLook.set(r.id, now);
        const m = await messageStatus(r.provider_msg_id);
        if (!m || m.status === 'queued') return;
        if ((await applyStatus({ id: r.id }, m.status, m.at, m.reason ?? undefined)) === 'changed') changed++;
      })
    );
  }
  if (lastLook.size > 20_000) for (const k of [...lastLook.keys()].slice(0, 10_000)) lastLook.delete(k);
  return changed;
}

let timer: NodeJS.Timeout | null = null;
export function startOmniTicks() {
  if (timer) return;
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    pollOmniTicks().catch((e) => console.error('[omni-ticks]', (e as Error).message)).finally(() => (running = false));
  }, EVERY_MS);
  timer.unref();
}
