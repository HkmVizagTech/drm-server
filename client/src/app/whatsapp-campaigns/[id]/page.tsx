"use client";

// One WhatsApp campaign run: what happened to the messages, why some failed, who gave afterwards and, for an
// invitation, who is coming and who came. The people list is loaded a tab at a time from the server (a campaign
// can go to 20,000+ numbers); the export has everyone in the tab.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { apiClient } from "@/lib/api";
import { currency, dateTime, number } from "@/lib/format";
import {
  Alert, Badge, Button, buttonClass, Card, EmptyState, PageHeader, SearchInput, Skeleton, StatTile, TableShell, Tabs, Tbody, Td, Th, Thead,
} from "@/components/ui";
import { CampaignLink } from "@/components/whatsapp/campaign-link";
import {
  accepted, type CampaignPerson, type CampaignSummary, downloadCsv, FAIL_REASONS, GIFT_DAYS, hasAnswers, pct,
} from "@/components/whatsapp/campaigns";

type Tab =
  | "all" | "delivered" | "read" | "pending" | "failed" | "not_on_whatsapp" | "opted_out" | "meta_limit" | "failed_other"
  | "gave" | "yes" | "no" | "none" | "came" | "yes_not_came" | "walk_in";

function StatusBadge({ p }: { p: CampaignPerson }) {
  if (p.walk_in && !p.status) return <Badge tone="info" dot>Walk-in</Badge>;
  if (p.status === "read") return <Badge tone="good" dot>Read</Badge>;
  if (p.status === "delivered") return <Badge tone="brand" dot>Delivered</Badge>;
  if (p.status === "failed") {
    const r = FAIL_REASONS.find((f) => f.key === (p.fail_reason === "other" ? "failed_other" : p.fail_reason));
    return <Badge tone={r?.tone === "warn" ? "warn" : "danger"} dot>{r?.label ?? "Failed"}</Badge>;
  }
  return <Badge>Not delivered yet</Badge>;
}

export default function CampaignPage() {
  const { id } = useParams<{ id: string }>();
  const [c, setC] = useState<CampaignSummary | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>("all");
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<{ rows: CampaignPerson[]; total: number } | null>(null);
  const [loadingPeople, setLoadingPeople] = useState(false);
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);

  const loadSummary = useCallback(
    (first: boolean) => {
      apiClient
        .get<{ campaign: CampaignSummary }>(`/api/wa-chat/campaigns/${encodeURIComponent(id)}`)
        .then((r) => {
          setC(r.campaign);
          // An invitation opens on who is coming.
          if (first && hasAnswers(r.campaign)) setTab("yes");
        })
        .catch((e) => setError(e instanceof Error ? e.message : "Could not load"));
    },
    [id]
  );
  useEffect(() => { loadSummary(true); }, [loadSummary]);

  // The people in the tab; a search waits for typing to pause, and only the latest request's answer is shown.
  const loadPeople = useCallback(
    (t: Tab, query: string) => {
      const mine = ++seq.current;
      setLoadingPeople(true);
      const sp = new URLSearchParams({ tab: t });
      if (query.trim()) sp.set("q", query.trim());
      apiClient
        .get<{ rows: CampaignPerson[]; total: number }>(`/api/wa-chat/campaigns/${encodeURIComponent(id)}/people?${sp}`)
        .then((r) => { if (mine === seq.current) setPeople(r); })
        .catch((e) => { if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not load the list"); })
        .finally(() => { if (mine === seq.current) setLoadingPeople(false); });
    },
    [id]
  );
  useEffect(() => {
    if (!c) return;
    const h = setTimeout(() => loadPeople(tab, q), q ? 300 : 0);
    return () => clearTimeout(h);
  }, [c, tab, q, loadPeople]);

  if (error && !c) return <div className="space-y-4"><Back /><Alert tone="danger">{error}</Alert></div>;
  if (!c) return <div className="space-y-4"><Back /><Skeleton className="h-40" /></div>;

  const invitation = hasAnswers(c);
  const tabs: { key: Tab; label: string; count: number }[] = [
    ...(invitation
      ? [
          { key: "yes" as Tab, label: "Coming", count: c.yes },
          { key: "came" as Tab, label: "Came", count: c.came_said_yes ?? 0 },
          { key: "yes_not_came" as Tab, label: "Said yes, not come", count: Math.max(0, c.yes - (c.came_said_yes ?? 0)) },
          { key: "walk_in" as Tab, label: "Walk-ins", count: c.walk_ins ?? 0 },
          { key: "no" as Tab, label: "Not coming", count: c.no },
        ]
      : []),
    { key: "all", label: "Everyone", count: c.sent },
    { key: "gave", label: "Gave", count: c.donors },
    { key: "read", label: "Read", count: c.read },
    { key: "delivered", label: "Delivered", count: c.delivered },
    { key: "pending", label: "Not delivered yet", count: c.pending },
    { key: "failed", label: "Failed", count: c.failed },
  ];
  const tabLabel = (t: Tab) =>
    tabs.find((x) => x.key === t)?.label ?? FAIL_REASONS.find((f) => f.key === t)?.label ?? "List";

  const exportTab = async () => {
    setExporting(true);
    try {
      await downloadCsv(`/api/wa-chat/campaigns/${encodeURIComponent(id)}/export?tab=${tab}`, `${c.name ?? "campaign"} - ${tabLabel(tab)}.csv`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Download failed. Try again.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4">
      <Back />
      <PageHeader
        eyebrow="WhatsApp campaign"
        title={c.name ?? "Campaign"}
        subtitle={`Sent ${dateTime(c.first_sent_at)}${c.parts > 1 ? ` in ${c.parts} parts` : ""}${c.template ? ` · template ${c.template}` : ""}`}
        actions={
          <Link href={`/whatsapp-campaigns/${encodeURIComponent(id)}/gate`} className={buttonClass(invitation ? "primary" : "secondary", "md")}>
            Gate check-in
          </Link>
        }
      />
      {error && <Alert tone="danger">{error}</Alert>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatTile label="Recipients" value={number(c.sent)} sub={`${number(accepted(c))} sent`} />
        <StatTile label="Delivered" value={number(c.delivered)} sub={`${pct(c.delivered, c.sent)} of recipients`} />
        <StatTile label="Read" value={number(c.read)} sub={`${pct(c.read, c.delivered)} of delivered`} accent="good" />
        <StatTile label="Failed" value={number(c.failed)} sub={`${pct(c.failed, c.sent)} of recipients`} accent={c.failed ? "danger" : "default"} />
        <StatTile label={`Gave in ${GIFT_DAYS} days`} value={currency(c.raised)} sub={`${number(c.donors)} donor${c.donors === 1 ? "" : "s"}`} accent="good" />
      </div>

      {invitation && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatTile label="Coming" value={number(c.yes)} accent="good" />
          <StatTile label="Came" value={number(c.came ?? 0)} sub={`${number(c.came_said_yes ?? 0)} said yes · ${number(c.walk_ins ?? 0)} walk-ins`} accent="good" />
          <StatTile label="Not coming" value={number(c.no)} />
          <StatTile label="No reply" value={number(c.no_reply)} />
        </div>
      )}

      <CampaignLink id={id} name={c.name ?? "campaign"} onChanged={() => loadSummary(false)} />

      {c.failed > 0 && (
        <Card>
          <p className="mb-3 font-medium text-ink">Why {number(c.failed)} failed</p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {FAIL_REASONS.filter((f) => c[f.key] > 0).map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => { setTab(f.key); setQ(""); }}
                className={`rounded-xl border p-3 text-left transition-colors hover:bg-sunken ${tab === f.key ? "border-brand-600 bg-brand-50" : "border-line-soft bg-surface"}`}
              >
                <span className={`text-xl font-semibold tabular-nums ${f.tone === "danger" ? "text-danger" : f.tone === "warn" ? "text-warn" : "text-ink"}`}>{number(c[f.key])}</span>
                <span className="ml-2 text-sm font-medium text-ink">{f.label}</span>
                <span className="mt-1 block text-xs text-ink-muted">{f.help}</span>
              </button>
            ))}
          </div>
        </Card>
      )}

      <Card>
        <div className="mb-3 space-y-3">
          <Tabs variant="pill" items={tabs} value={tabs.some((t) => t.key === tab) ? tab : ""} onChange={(k) => { setTab(k as Tab); setQ(""); }} />
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput value={q} onChange={setQ} placeholder="Search name or number" className="w-full sm:w-72" />
            {!tabs.some((t) => t.key === tab) && <Badge tone="info">{tabLabel(tab)}</Badge>}
            <span className="flex-1" />
            <Button variant="secondary" icon="download" loading={exporting} disabled={!people?.total} onClick={exportTab}>
              Download {tabLabel(tab)}{people?.total ? ` (${number(people.total)})` : ""}
            </Button>
          </div>
        </div>
        {!people ? (
          <Skeleton className="h-40" />
        ) : people.rows.length === 0 ? (
          <EmptyState icon="users" title="Nobody here" message={q ? "No one matches that search." : "No one in this group."} />
        ) : (
          <div className={loadingPeople ? "opacity-60 transition-opacity" : "transition-opacity"}>
            {people.total > people.rows.length && (
              <p className="mb-2 text-xs text-ink-muted">
                Showing {number(people.rows.length)} of {number(people.total)}. Search, or download the list for everyone.
              </p>
            )}
            <TableShell>
              <Thead>
                <Th>Name</Th>
                <Th>Phone</Th>
                <Th>Message</Th>
                {invitation && <Th>Answer</Th>}
                <Th align="right">Gave</Th>
                <Th>{""}</Th>
              </Thead>
              <Tbody>
                {people.rows.map((p) => (
                  <tr key={p.phone}>
                    <Td className="font-medium text-ink">{p.name || "-"}</Td>
                    <Td className="tabular-nums">{p.phone}</Td>
                    <Td><StatusBadge p={p} /></Td>
                    {invitation && (
                      <Td>
                        {p.answer === "yes" ? <Badge tone="good" dot>Coming</Badge> : p.answer === "no" ? <Badge tone="danger" dot>Not coming</Badge> : <span className="text-ink-faint">-</span>}
                        {p.came_at && <Badge tone="brand" dot>Came</Badge>}
                      </Td>
                    )}
                    <Td align="right" className="tabular-nums">{p.gave ? currency(p.gave) : "-"}</Td>
                    <Td align="right">
                      <Link className="text-sm font-medium text-brand-700 hover:underline" href={`/whatsapp?phone=${encodeURIComponent(p.phone)}`}>Open chat</Link>
                    </Td>
                  </tr>
                ))}
              </Tbody>
            </TableShell>
          </div>
        )}
      </Card>
    </div>
  );
}

function Back() {
  return (
    <Link href="/whatsapp-campaigns" className="inline-flex items-center gap-1 text-sm font-medium text-ink-muted hover:text-ink">
      ← All campaigns
    </Link>
  );
}
