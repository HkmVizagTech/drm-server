// A donation receipt that Omni accepted and Meta then refused (the number's spam or quality limit, a marketing hold)
// is sent again from the Gupshup number. DRM is the one that hears of the failure - Omni's delivery report arrives
// here - so it asks the HKM site, which holds the receipt and its PDF, to send it again (see requestReceiptFallback).
//
// Only the HKM site's receipts: the message text identifies them. A failure that another number cannot fix (not on
// WhatsApp, opted out) is left to the HKM site to refuse. The site sends each receipt's fallback at most once, so a
// repeat from here does no harm. Nothing here ever throws into the delivery report that triggered it.

import { isSiteConfigured, requestReceiptFallback } from './hkmvClient';

const RECEIPT_TEXT = /successfully received your contribution/i;
const enabled = () => process.env.RECEIPT_FALLBACK !== 'off';

const queue: { messageId: string; reason: string }[] = [];
const seen = new Set<string>();
let timer: NodeJS.Timeout | null = null;
let busy = false;

async function drain(): Promise<void> {
  if (busy || !queue.length) return;
  busy = true;
  try {
    while (queue.length) {
      const batch = queue.splice(0, 50);
      try {
        const r = await requestReceiptFallback(batch);
        console.log(`[receipt-fallback] ${r.sent} sent again from Gupshup, ${r.skipped} skipped, ${r.failed} failed`);
      } catch (e) {
        console.error('[receipt-fallback] could not reach the HKM site:', (e as Error).message);
      }
    }
  } finally {
    busy = false;
  }
}

/** Call when a message is reported failed. Does nothing unless it is an HKM site receipt. */
export function maybeQueueReceiptFallback(wamid: string | null | undefined, body: string | null | undefined, reason: string): void {
  try {
    if (!enabled() || !wamid || !body || !RECEIPT_TEXT.test(body) || seen.has(wamid) || !isSiteConfigured('hkmv')) return;
    seen.add(wamid);
    if (seen.size > 20_000) seen.clear();
    queue.push({ messageId: wamid, reason: String(reason ?? '').slice(0, 200) });
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        void drain();
      }, 5_000);
      timer.unref?.();
    }
  } catch (e) {
    console.error('[receipt-fallback] not queued:', (e as Error).message);
  }
}
