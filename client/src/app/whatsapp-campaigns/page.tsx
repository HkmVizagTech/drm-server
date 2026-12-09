"use client";

// WhatsApp campaigns: each run sent from the WhatsApp CRM, one row per run (a big list goes out in parts and the
// server counts them together), with what happened to the messages and the money given through the campaign's UTM link.
// Open one for the people.

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiClient } from "@/lib/api";
import { currency, dateTime, istToday, number } from "@/lib/format";
import { Alert, Button, buttonPrimary, Card, EmptyState, PageHeader, Skeleton, TableShell, Tbody, Td, Th, Thead } from "@/components/ui";
import { accepted, type CampaignSummary, downloadCsv, hasAnswers, pct } from "@/components/whatsapp/campaigns";

function Cleanup() {
  const [c, setC] = useState<{ total: number; not_on_whatsapp: number; opted_out: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    apiClient.get<{ total: number; not_on_whatsapp: number; opted_out: number }>("/api/wa-chat/campaigns/cleanup").then(setC).catch(() => setC(null));
  }, []);
  if (!c || !c.total) return null;
  const download = async () => {
    setBusy(true);
    setError("");
    try {
      await downloadCsv("/api/wa-chat/campaigns/cleanup.csv", `whatsapp-numbers-to-remove-${istToday()}.csv`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Download failed. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-ink">{number(c.total)} numbers cannot get WhatsApp campaigns</p>
          <p className="mt-0.5 text-sm text-ink-muted">
            {number(c.not_on_whatsapp)} not on WhatsApp{c.opted_out ? ` · ${number(c.opted_out)} stopped marketing messages` : ""}. Remove them from the
            WhatsApp CRM so the next campaign does not pay for them, and call them instead.
          </p>
          {error && <p className="mt-1 text-sm text-danger">{error}</p>}
        </div>
        <Button variant="secondary" icon="download" loading={busy} onClick={download}>Download list</Button>
      </div>
    </Card>
  );
}

export default function WhatsAppCampaignsPage() {
  const router = useRouter();
  const [list, setList] = useState<CampaignSummary[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiClient
      .get<{ campaigns: CampaignSummary[] }>("/api/wa-chat/campaigns")
      .then((r) => setList(r.campaigns))
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load"));
  }, []);
  const [platform, setPlatform] = useState<"all" | "flaxxa" | "gupshup">("all");
  const answers = (list ?? []).some(hasAnswers);
  const shown = (list ?? []).filter((c) => platform === "all" || c.platform === platform || c.platform === "both");
  const PLATFORM_LABEL = { flaxxa: "Flaxxa number", gupshup: "Gupshup number", both: "Both numbers" } as const;

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="WhatsApp"
        title="WhatsApp campaigns"
        actions={<Link href="/whatsapp-campaigns/send" className={buttonPrimary}>Bulk send</Link>}
      />
      {error && <Alert tone="danger">{error}</Alert>}
      {!list && !error && <Skeleton className="h-40" />}
      {list && list.length === 0 && (
        <Card><EmptyState icon="message" title="No campaigns yet" message="Campaigns sent from DRM (Bulk send) or the WhatsApp CRM appear here." /></Card>
      )}
      {list && list.length > 0 && (
        <>
          <Cleanup />
          <div role="tablist" aria-label="Sent from" className="flex w-fit gap-1 rounded-[10px] bg-neutral-200/70 p-1 text-[0.8125rem]">
            {([["all", "All"], ["flaxxa", "Flaxxa number"], ["gupshup", "Gupshup number"]] as const).map(([k, label]) => (
              <button key={k} role="tab" aria-selected={platform === k} onClick={() => setPlatform(k)} className={`min-h-9 whitespace-nowrap rounded-[8px] px-3.5 py-1.5 font-medium transition-all ${platform === k ? "bg-surface text-ink shadow-flat" : "text-ink-muted hover:text-ink"}`}>{label}</button>
            ))}
          </div>
          <Card>
            <TableShell>
              <Thead>
                <Th>Campaign</Th>
                <Th>Sent from</Th>
                <Th align="right">Recipients</Th>
                <Th align="right">Delivered</Th>
                <Th align="right">Read</Th>
                <Th align="right">Failed</Th>
                <Th align="right">Donations (UTM)</Th>
                {answers && <Th align="right">Said yes</Th>}
              </Thead>
              <Tbody>
                {shown.map((c) => (
                  <tr key={c.id} className="cursor-pointer" onClick={() => router.push(`/whatsapp-campaigns/${c.id}`)}>
                    <Td>
                      <Link href={`/whatsapp-campaigns/${c.id}`} className="font-medium text-ink hover:underline" onClick={(e) => e.stopPropagation()}>
                        {c.name ?? "Campaign"}
                      </Link>
                      <div className="text-xs text-ink-muted">{dateTime(c.first_sent_at)}{c.parts > 1 ? ` · ${c.parts} parts` : ""}</div>
                    </Td>
                    <Td>
                      <span className={`rounded-full px-2 py-0.5 text-2xs font-semibold ${c.platform === "gupshup" ? "bg-violet-100 text-violet-800" : c.platform === "both" ? "bg-neutral-200 text-ink" : "bg-emerald-100 text-emerald-800"}`}>{PLATFORM_LABEL[c.platform ?? "flaxxa"]}</span>
                    </Td>
                    <Td align="right">
                      <span className="tabular-nums">{number(c.sent)}</span>
                      <div className="text-xs text-ink-muted">{number(accepted(c))} sent</div>
                    </Td>
                    <Td align="right">
                      <span className="tabular-nums">{number(c.delivered)}</span>
                      <div className="text-xs text-ink-muted">{pct(c.delivered, c.sent)}</div>
                    </Td>
                    <Td align="right">
                      <span className="font-semibold tabular-nums text-good">{number(c.read)}</span>
                      <div className="text-xs text-ink-muted">{pct(c.read, c.delivered)} of delivered</div>
                    </Td>
                    <Td align="right">
                      <span className={`tabular-nums ${c.failed ? "text-danger" : ""}`}>{number(c.failed)}</span>
                      <div className="text-xs text-ink-muted">{pct(c.failed, c.sent)}</div>
                    </Td>
                    <Td align="right">
                      {c.link?.tag ? (
                        <>
                          <span className="font-semibold tabular-nums text-good">{currency(c.link.raised)}</span>
                          <div className="text-xs text-ink-muted">{number(c.link.donations)} donation{c.link.donations === 1 ? "" : "s"} · utm “{c.link.tag}”</div>
                        </>
                      ) : (
                        <span className="text-ink-faint">No link</span>
                      )}
                    </Td>
                    {answers && (
                      <Td align="right">
                        {hasAnswers(c) ? (
                          <>
                            <span className="font-semibold tabular-nums text-good">{number(c.yes)}</span>
                            <div className="text-xs text-ink-muted">{number(c.no)} said no</div>
                          </>
                        ) : "-"}
                      </Td>
                    )}
                  </tr>
                ))}
              </Tbody>
            </TableShell>
          </Card>
        </>
      )}
    </div>
  );
}
