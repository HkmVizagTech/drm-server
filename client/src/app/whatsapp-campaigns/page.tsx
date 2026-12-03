"use client";

// WhatsApp campaigns: what was sent from the WhatsApp CRM, and who answered an invitation Yes or No.
// The counts come from the donors' own replies (button taps and typed yes/no) - see server services/waCampaigns.ts.

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { dateTime, number } from "@/lib/format";
import { Alert, Badge, Button, Card, EmptyState, PageHeader, Skeleton, StatTile, TableShell, Tbody, Td, Th, Thead } from "@/components/ui";

interface Summary {
  id: string; name: string | null; template: string | null; first_sent_at: string;
  sent: number; delivered: number; read: number; yes: number; no: number; no_reply: number;
}
interface Person { conversation_id: string; phone: string; name: string | null; message_status: string; sent_at: string; answer: "yes" | "no" | null; answered_at: string | null }
type Tab = "yes" | "no" | "none" | "all";

function csv(rows: Person[]): string {
  const q = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const lines = [["Name", "Phone", "Answer"].map(q).join(",")];
  for (const p of rows) lines.push([p.name ?? "", p.phone, p.answer === "yes" ? "Coming" : p.answer === "no" ? "Not coming" : "No reply"].map(q).join(","));
  return lines.join("\n");
}

function Detail({ id, onBack }: { id: string; onBack: () => void }) {
  const [data, setData] = useState<{ campaign: Summary; people: Person[] } | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>("yes");
  useEffect(() => {
    apiClient.get<{ campaign: Summary; people: Person[] }>(`/api/wa-chat/campaigns/${id}`).then(setData).catch((e) => setError(e instanceof Error ? e.message : "Could not load"));
  }, [id]);
  const shown = useMemo(() => (data?.people ?? []).filter((p) => (tab === "all" ? true : tab === "none" ? !p.answer : p.answer === tab)), [data, tab]);
  const c = data?.campaign;
  const download = () => {
    const url = URL.createObjectURL(new Blob(["﻿" + csv(data?.people ?? [])], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url; a.download = `${c?.name ?? "campaign"}-answers.csv`; a.click();
    URL.revokeObjectURL(url);
  };
  const tabs: { key: Tab; label: string; n: number }[] = c
    ? [{ key: "yes", label: "Coming", n: c.yes }, { key: "no", label: "Not coming", n: c.no }, { key: "none", label: "No reply", n: c.no_reply }, { key: "all", label: "Everyone", n: c.sent }]
    : [];
  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" onClick={onBack}>← All campaigns</Button>
      {error && <Alert tone="danger">{error}</Alert>}
      {!data && !error && <Skeleton className="h-40" />}
      {c && (
        <>
          <PageHeader eyebrow="WhatsApp campaign" title={c.name ?? "Campaign"} subtitle={`Sent ${dateTime(c.first_sent_at)}${c.template ? ` · template ${c.template}` : ""}`} />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <StatTile label="Sent to" value={number(c.sent)} />
            <StatTile label="Coming" value={number(c.yes)} accent="good" />
            <StatTile label="Not coming" value={number(c.no)} accent={c.no ? "danger" : "default"} />
            <StatTile label="No reply yet" value={number(c.no_reply)} />
            <StatTile label="Read" value={number(c.read)} sub={`${number(c.delivered)} delivered`} />
          </div>
          <Card>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              {tabs.map((t) => (
                <Button key={t.key} size="sm" variant={tab === t.key ? "primary" : "ghost"} onClick={() => setTab(t.key)}>{t.label} ({number(t.n)})</Button>
              ))}
              <span className="flex-1" />
              <Button size="sm" variant="ghost" onClick={download} disabled={!data?.people.length}>Export (Coming / Not coming / No reply)</Button>
            </div>
            {shown.length === 0 ? (
              <EmptyState icon="message" title="Nobody here" message="No one in this group yet." />
            ) : (
              <TableShell>
                <Thead><tr><Th>Name</Th><Th>Phone</Th><Th>Answer</Th><Th>{""}</Th></tr></Thead>
                <Tbody>
                  {shown.map((p) => (
                    <tr key={p.conversation_id}>
                      <Td>{p.name || "-"}</Td>
                      <Td>{p.phone}</Td>
                      <Td>{p.answer === "yes" ? <Badge tone="good" dot>Coming</Badge> : p.answer === "no" ? <Badge tone="danger" dot>Not coming</Badge> : <Badge>No reply</Badge>}</Td>
                      <Td><Link className="text-sm text-brand-700 underline" href={`/whatsapp?phone=${encodeURIComponent(p.phone)}`}>Open chat</Link></Td>
                    </tr>
                  ))}
                </Tbody>
              </TableShell>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

export default function WhatsAppCampaignsPage() {
  const [list, setList] = useState<Summary[] | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => apiClient.get<{ campaigns: Summary[] }>("/api/wa-chat/campaigns").then((r) => setList(r.campaigns)).catch((e) => setError(e instanceof Error ? e.message : "Could not load")), []);
  useEffect(() => { void load(); }, [load]);
  if (open) return <Detail id={open} onBack={() => setOpen(null)} />;
  return (
    <div className="space-y-4">
      <PageHeader eyebrow="WhatsApp" title="WhatsApp campaigns" subtitle="Bulk messages sent from the WhatsApp CRM. For an invitation with Yes / No buttons, see who is coming." />
      {error && <Alert tone="danger">{error}</Alert>}
      {!list && !error && <Skeleton className="h-40" />}
      {list && list.length === 0 && <Card><EmptyState icon="message" title="No campaigns yet" message="Campaigns sent from the WhatsApp CRM appear here." /></Card>}
      {list && list.length > 0 && (
        <Card>
          <TableShell>
            <Thead><tr><Th>Campaign</Th><Th>Sent</Th><Th>Read</Th><Th>Coming</Th><Th>Not coming</Th><Th>No reply</Th></tr></Thead>
            <Tbody>
              {list.map((c) => (
                <tr key={c.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setOpen(c.id)}>
                  <Td><div className="font-medium">{c.name ?? "Campaign"}</div><div className="text-xs text-slate-500">{dateTime(c.first_sent_at)}</div></Td>
                  <Td>{number(c.sent)}</Td>
                  <Td>{number(c.read)}</Td>
                  <Td><span className="font-semibold text-emerald-700">{number(c.yes)}</span></Td>
                  <Td>{number(c.no)}</Td>
                  <Td>{number(c.no_reply)}</Td>
                </tr>
              ))}
            </Tbody>
          </TableShell>
        </Card>
      )}
    </div>
  );
}
