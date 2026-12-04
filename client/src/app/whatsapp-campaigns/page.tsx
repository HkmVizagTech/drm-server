"use client";

// WhatsApp campaigns: each run sent from the WhatsApp CRM, one row per run (a big list goes out in parts and the
// server counts them together), with what happened to the messages and who gave afterwards. Open one for the people.

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiClient } from "@/lib/api";
import { currency, dateTime, istToday, number } from "@/lib/format";
import { Alert, Button, Card, EmptyState, PageHeader, Skeleton, TableShell, Tbody, Td, Th, Thead } from "@/components/ui";
import { accepted, type CampaignSummary, downloadCsv, GIFT_DAYS, hasAnswers, pct } from "@/components/whatsapp/campaigns";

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
  const answers = (list ?? []).some(hasAnswers);

  return (
    <div className="space-y-4">
      <PageHeader eyebrow="WhatsApp" title="WhatsApp campaigns" />
      {error && <Alert tone="danger">{error}</Alert>}
      {!list && !error && <Skeleton className="h-40" />}
      {list && list.length === 0 && (
        <Card><EmptyState icon="message" title="No campaigns yet" message="Campaigns sent from the WhatsApp CRM appear here." /></Card>
      )}
      {list && list.length > 0 && (
        <>
          <Cleanup />
          <Card>
            <TableShell>
              <Thead>
                <Th>Campaign</Th>
                <Th align="right">Recipients</Th>
                <Th align="right">Delivered</Th>
                <Th align="right">Read</Th>
                <Th align="right">Failed</Th>
                <Th align="right">Via link</Th>
                <Th align="right">Gave in {GIFT_DAYS} days</Th>
                {answers && <Th align="right">Coming</Th>}
              </Thead>
              <Tbody>
                {list.map((c) => (
                  <tr key={c.id} className="cursor-pointer" onClick={() => router.push(`/whatsapp-campaigns/${c.id}`)}>
                    <Td>
                      <Link href={`/whatsapp-campaigns/${c.id}`} className="font-medium text-ink hover:underline" onClick={(e) => e.stopPropagation()}>
                        {c.name ?? "Campaign"}
                      </Link>
                      <div className="text-xs text-ink-muted">{dateTime(c.first_sent_at)}{c.parts > 1 ? ` · ${c.parts} parts` : ""}</div>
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
                          <div className="text-xs text-ink-muted">{number(c.link.donations)} via “{c.link.tag}”</div>
                        </>
                      ) : (
                        <span className="text-ink-faint">No link</span>
                      )}
                    </Td>
                    <Td align="right">
                      <span className="font-semibold tabular-nums text-ink">{currency(c.raised)}</span>
                      <div className="text-xs text-ink-muted">{number(c.donors)} donor{c.donors === 1 ? "" : "s"}</div>
                    </Td>
                    {answers && (
                      <Td align="right">
                        {hasAnswers(c) ? (
                          <>
                            <span className="font-semibold tabular-nums text-good">{number(c.yes)}</span>
                            <div className="text-xs text-ink-muted">{number(c.no)} not coming</div>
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
