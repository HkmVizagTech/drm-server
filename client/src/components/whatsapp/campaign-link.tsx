"use client";

// Donations that came through a campaign's donate link: the link carries utm_campaign (the campaign's "link tag",
// e.g. "ekd"), the website forwards it to DRM on the donation, and the server counts the tagged donations on the
// campaign's day: from its first send until midnight (services/waCampaigns.ts). An admin can change
// the tag; the suggestions are the tags seen on donations in the week after the campaign went out.

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { currency, dateTime, number, shortDate } from "@/lib/format";
import { Alert, Badge, Button, Card, Input, Skeleton, TableShell, Tbody, Td, Th, Thead } from "@/components/ui";
import { toast } from "@/components/toast";
import { downloadCsv, type LinkDonation, type LinkStats } from "@/components/whatsapp/campaigns";

interface LinkData {
  link: LinkStats | null;
  rows: LinkDonation[];
  sources: { utm_source: string | null; utm_medium: string | null; donations: number; raised: number }[];
  suggestions: { tag: string; donations: number; raised: number }[];
}

export function CampaignLink({ id, name, onChanged }: { id: string; name: string; onChanged: () => void }) {
  const { user } = useAuth();
  const router = useRouter();
  const isAdmin = user?.role === "admin";
  const base = `/api/wa-chat/campaigns/${encodeURIComponent(id)}`;
  const [data, setData] = useState<LinkData | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [tag, setTag] = useState("");
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(() => {
    apiClient.get<LinkData>(`${base}/link`).then(setData).catch((e) => setError(e instanceof Error ? e.message : "Could not load"));
  }, [base]);
  useEffect(() => { load(); }, [load]);

  const save = async (value: string | null) => {
    setSaving(true);
    try {
      await apiClient.put(`${base}/tag`, { tag: value });
      toast.success(value === null ? "Link tag reset to the template name" : value === "" ? "Marked as no link" : `Link tag set to “${value.trim().toLowerCase()}”`);
      setEditing(false);
      load();
      onChanged();
    } catch (e) {
      toast.error("Could not save the tag", e instanceof Error ? e.message : undefined);
    } finally {
      setSaving(false);
    }
  };
  const submit = (e: FormEvent) => { e.preventDefault(); if (tag.trim()) void save(tag); };

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadCsv(`${base}/link-export`, `${name} - donations via link.csv`);
    } catch (e) {
      toast.error("Download failed", e instanceof Error ? e.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data) return <Skeleton className="h-32" />;
  const link = data.link;

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-ink">Donations through the campaign link</p>
          {link?.tag ? (
            <p className="mt-0.5 text-sm text-ink-muted">
              Donations whose link carried <span className="font-mono text-ink">utm_campaign={link.tag}</span>
              {link.tag_set ? "" : " (the template name)"}, on the campaign day: from {dateTime(link.from)} until midnight.
            </p>
          ) : (
            <p className="mt-0.5 text-sm text-ink-muted">This campaign is marked as having no donate link.</p>
          )}
        </div>
        {link?.tag && (
          <div className="text-right">
            <p className="text-2xl font-bold tabular-nums text-good">{currency(link.raised)}</p>
            <p className="text-xs text-ink-muted">{number(link.donations)} donation{link.donations === 1 ? "" : "s"} · {number(link.donors)} donor{link.donors === 1 ? "" : "s"}</p>
          </div>
        )}
      </div>

      {isAdmin && !editing && (
        <button type="button" className="mt-2 text-sm font-medium text-brand-700 hover:underline" onClick={() => { setTag(link?.tag ?? ""); setEditing(true); }}>
          {link?.tag ? "Change link tag" : "Set the link tag"}
        </button>
      )}
      {isAdmin && editing && (
        <form onSubmit={submit} className="mt-3 space-y-3 rounded-xl border border-line-soft bg-sunken p-3">
          <p className="text-sm text-ink-soft">
            The <span className="font-mono">utm_campaign</span> in this campaign’s donate link. Pick one seen on donations after it went out, or type it.
          </p>
          {data.suggestions.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {data.suggestions.map((s) => (
                <button
                  key={s.tag}
                  type="button"
                  onClick={() => setTag(s.tag)}
                  className={`rounded-pill border px-2.5 py-1 text-xs transition-colors ${tag === s.tag ? "border-brand-600 bg-brand-50 text-brand-800" : "border-line bg-surface text-ink-soft hover:bg-sunken"}`}
                >
                  {s.tag} · {number(s.donations)} · {currency(s.raised)}
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="e.g. ekd" className="max-w-xs font-mono" maxLength={120} />
            <Button type="submit" loading={saving} disabled={!tag.trim()}>Save</Button>
            <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
          <div className="flex flex-wrap gap-3 text-xs">
            {link?.tag_set && <button type="button" className="font-medium text-ink-muted underline" onClick={() => void save(null)}>Use the template name</button>}
            <button type="button" className="font-medium text-ink-muted underline" onClick={() => void save("")}>This campaign had no link</button>
          </div>
        </form>
      )}

      {link?.tag && data.sources.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2">
          {data.sources.map((s) => (
            <Badge key={`${s.utm_source}|${s.utm_medium}`} tone="neutral">
              {s.utm_source || "?"} / {s.utm_medium || "?"} · {number(s.donations)} · {currency(s.raised)}
            </Badge>
          ))}
        </div>
      )}

      {link?.tag && data.rows.length > 0 && (
        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs text-ink-muted">
              {data.rows.length < link.donations ? `Latest ${number(data.rows.length)} of ${number(link.donations)}. ` : ""}
              Click a donor to open their profile. “Forwarded” means the number was not sent this campaign: the link was shared, or they gave with another number.
            </p>
            <Button size="sm" variant="secondary" icon="download" loading={exporting} onClick={exportCsv}>Download</Button>
          </div>
          <TableShell>
            <Thead>
              <Th>Name</Th>
              <Th>Phone</Th>
              <Th align="right">Amount</Th>
              <Th>When</Th>
              <Th align="right">Times given</Th>
              <Th align="right">Total given</Th>
              <Th>Page</Th>
              <Th>{""}</Th>
            </Thead>
            <Tbody>
              {data.rows.map((d, i) => (
                <tr
                  key={`${d.phone}-${d.given_at}-${i}`}
                  className={d.person_id ? "cursor-pointer" : undefined}
                  onClick={d.person_id ? () => router.push(`/people/${d.person_id}`) : undefined}
                >
                  <Td className="font-medium text-ink">
                    {d.person_id ? (
                      <Link href={`/people/${d.person_id}`} className="hover:underline" onClick={(e) => e.stopPropagation()}>{d.name || "-"}</Link>
                    ) : (d.name || "-")}
                  </Td>
                  <Td className="tabular-nums">{d.phone || "-"}</Td>
                  <Td align="right" className="tabular-nums">{currency(d.amount)}</Td>
                  <Td>{dateTime(d.given_at)}</Td>
                  <Td align="right" className="tabular-nums">
                    {d.gifts <= 1 ? <Badge tone="brand">First gift</Badge> : (
                      <>
                        {number(d.gifts)}
                        {d.first_given_at && <div className="text-xs text-ink-muted">since {shortDate(d.first_given_at)}</div>}
                      </>
                    )}
                  </Td>
                  <Td align="right" className="tabular-nums">{currency(d.total_given)}</Td>
                  <Td className="text-ink-muted">{d.page || "-"}</Td>
                  <Td>{d.was_sent ? <Badge tone="good">Sent this</Badge> : <Badge tone="info">Forwarded</Badge>}</Td>
                </tr>
              ))}
            </Tbody>
          </TableShell>
        </div>
      )}
    </Card>
  );
}
