"use client";

// How the devotees' days went: the overview (one row per devotee) and the visits behind it (one row per
// check-in, with where it was). For the admin across all branches, and for a branch admin across their own.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { apiClient } from "@/lib/api";
import { clockTime, currency, number, shortDate } from "@/lib/format";
import { duration, mapLink, visitSeconds, type DevoteeDay, type Overview, type TeamVisit } from "@/lib/devotee-team";
import { Alert, Avatar, Badge, Card, EmptyState, Icon, StatTile, TableShell, Tbody, Td, Th, Thead } from "@/components/ui";

export interface Scope {
  branch: string;
  from: string;
  to: string;
}

const qs = (s: Scope, extra: Record<string, string> = {}) =>
  new URLSearchParams({ branch: s.branch, from: s.from, to: s.to, ...extra }).toString();

/** A row that opens the devotee's page when clicked anywhere except on a button, link or switch inside it. */
export function openDevotee(router: { push: (href: string) => void }, id: string) {
  return (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest("button, a, input, [role=switch]")) return;
    router.push(`/devotee-team/${id}`);
  };
}

export const branchName = (branches: { code: string; name: string }[], code: string) => branches.find((b) => b.code === code)?.name ?? code;

/** Placeholder rows while a table loads. (The UI kit's own SkeletonRows brings a tbody, which nests badly in one.) */
export function LoadingRows({ rows = 4, cols }: { rows?: number; cols: number }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, r) => (
        <tr key={r}>
          {Array.from({ length: cols }).map((_, c) => (
            <Td key={c}>
              <div className="h-3 w-3/5 rounded shimmer" />
            </Td>
          ))}
        </tr>
      ))}
    </>
  );
}

function Where({ lat, lng, label }: { lat: number | null; lng: number | null; label: string }) {
  const href = mapLink(lat, lng);
  if (!href) return <span className="text-ink-faint">-</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="-my-2 inline-flex items-center gap-1 py-2 text-[0.8125rem] font-medium text-brand-700 hover:underline lg:text-sm">
      <Icon name="mapPin" size={13} />
      {label}
    </a>
  );
}

/* ---------------------------------------------------------------------------- overview */

export function OverviewView({
  scope,
  branches,
  showBranch,
  onOpenVisits,
}: {
  scope: Scope;
  branches: { code: string; name: string }[];
  showBranch: boolean;
  onOpenVisits: (devoteeId: string) => void;
}) {
  const router = useRouter();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setData(null);
    apiClient
      .get<Overview>(`/api/devotee-team/overview?${qs(scope)}`)
      .then((r) => live && (setData(r), setError(null)))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope.branch, scope.from, scope.to]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = data?.totals;

  return (
    <div className="space-y-5">
      {error && <Alert tone="danger">{error}</Alert>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Checked in now" value={t ? number(t.checked_in_now) : "-"} sub={t ? `of ${number(t.devotees)} devotees` : undefined} icon="mapPin" loading={!t} />
        <StatTile label="People met" value={t ? number(t.people_met) : "-"} sub={t ? `${number(t.visits)} visit${t.visits === 1 ? "" : "s"}` : undefined} icon="users" loading={!t} />
        <StatTile label="Collected" value={t ? currency(t.donations) : "-"} sub="as the devotees reported" icon="rupee" loading={!t} />
        <StatTile label="Leads added" value={t ? number(t.leads_added) : "-"} sub={t ? `${duration(t.seconds)} out in all` : undefined} icon="userPlus" loading={!t} />
      </div>

      <Card padded={false} className="overflow-hidden">
        <TableShell>
          <Thead>
            <Th>Devotee</Th>
            <Th>Today</Th>
            <Th align="right">Visits</Th>
            <Th align="right">Time out</Th>
            <Th align="right">People met</Th>
            <Th align="right">Collected</Th>
            <Th align="right">Leads added</Th>
            <Th align="right">Receipts</Th>
            <Th>{""}</Th>
          </Thead>
          <Tbody>
            {!data ? (
              <LoadingRows rows={5} cols={9} />
            ) : data.devotees.length === 0 ? (
              <tr>
                <Td colSpan={9}>
                  <EmptyState icon="users" title="No devotees here yet" message="Add devotees in the Devotees tab and they appear here." />
                </Td>
              </tr>
            ) : (
              data.devotees.map((d: DevoteeDay) => (
                <tr key={d.id} onClick={openDevotee(router, d.id)} className={`cursor-pointer hover:bg-sunken/60 ${d.active ? "" : "opacity-60"}`}>
                  <Td>
                    <div className="flex items-center gap-2.5">
                      <Avatar name={d.name} size="sm" />
                      <div className="min-w-0">
                        <Link href={`/devotee-team/${d.id}`} className="font-medium text-ink hover:text-brand-700 hover:underline">{d.name}</Link>
                        <p className="text-xs tabular-nums text-ink-muted">
                          {d.phone}
                          {showBranch && ` · ${branchName(branches, d.branch)}`}
                        </p>
                      </div>
                    </div>
                  </Td>
                  <Td>
                    {d.open_since ? (
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <Badge tone="good" dot>
                          In since {clockTime(d.open_since)}
                        </Badge>
                        <Where lat={d.in_lat} lng={d.in_lng} label="Where" />
                      </span>
                    ) : d.last_in ? (
                      <span className="text-[0.8125rem] text-ink-muted">Last in {clockTime(d.last_in)}</span>
                    ) : (
                      <Badge tone="neutral">Not in</Badge>
                    )}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {number(d.visits)}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {d.visits ? duration(d.seconds) : "-"}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {number(d.people_met)}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {currency(d.donations)}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {number(d.leads_added)}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {d.receipts ? `${d.receipts} · ${currency(d.receipt_amount)}` : "-"}
                  </Td>
                  <Td align="right">
                    <button type="button" onClick={() => onOpenVisits(d.id)} className="text-[0.8125rem] font-semibold text-brand-700 hover:underline">
                      Visits
                    </button>
                  </Td>
                </tr>
              ))
            )}
          </Tbody>
        </TableShell>
      </Card>
    </div>
  );
}

/* ---------------------------------------------------------------------------- visits */

export function VisitsView({
  scope,
  devoteeId,
  devoteeName,
  branches,
  showBranch,
  onClearDevotee,
}: {
  scope: Scope;
  devoteeId: string;
  devoteeName: string;
  branches: { code: string; name: string }[];
  showBranch: boolean;
  onClearDevotee: () => void;
}) {
  const [rows, setRows] = useState<TeamVisit[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setRows(null);
    apiClient
      .get<{ visits: TeamVisit[] }>(`/api/devotee-team/visits?${qs(scope, devoteeId ? { devotee: devoteeId } : {})}`)
      .then((r) => live && (setRows(r.visits), setError(null)))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope.branch, scope.from, scope.to, devoteeId]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-3">
      {error && <Alert tone="danger">{error}</Alert>}
      {devoteeId && (
        <div className="flex items-center gap-2">
          <Badge tone="brand">{devoteeName || "One devotee"}</Badge>
          <button type="button" onClick={onClearDevotee} className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
            Show everyone
          </button>
        </div>
      )}
      <Card padded={false} className="overflow-hidden">
        <TableShell>
          <Thead>
            <Th>Devotee</Th>
            <Th>Date</Th>
            <Th>In → Out</Th>
            <Th align="right">Time</Th>
            <Th align="right">People met</Th>
            <Th align="right">Collected</Th>
            <Th>Progress</Th>
            <Th>Location</Th>
          </Thead>
          <Tbody>
            {!rows ? (
              <LoadingRows rows={5} cols={8} />
            ) : rows.length === 0 ? (
              <tr>
                <Td colSpan={8}>
                  <EmptyState icon="mapPin" title="No visits in this period" message="Check-ins appear here with where they were made." />
                </Td>
              </tr>
            ) : (
              rows.map((v) => (
                <tr key={v.id}>
                  <Td>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-medium text-ink">
                      {v.devotee_name}
                      {v.auto && <Badge tone="brand">Auto</Badge>}
                    </p>
                    {showBranch && <p className="text-xs text-ink-muted">{branchName(branches, v.branch)}</p>}
                  </Td>
                  <Td className="whitespace-nowrap">{shortDate(v.checked_in_at)}</Td>
                  <Td className="whitespace-nowrap tabular-nums">
                    <span className="whitespace-nowrap">{clockTime(v.checked_in_at)}</span>
                    {" → "}
                    {v.no_return ? (
                      <span className="whitespace-nowrap text-ink-muted">did not return</span>
                    ) : v.checked_out_at ? (
                      <span className="whitespace-nowrap">{clockTime(v.checked_out_at)}</span>
                    ) : (
                      <Badge tone="good" dot>Still out</Badge>
                    )}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {duration(visitSeconds(v))}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {v.checked_out_at && (!v.auto || v.people_met > 0) ? number(v.people_met) : "-"}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {v.checked_out_at && (!v.auto || v.donations_amount > 0) ? currency(v.donations_amount) : "-"}
                  </Td>
                  <Td className="min-w-48 max-w-xs [overflow-wrap:anywhere]">{v.progress || <span className="text-ink-faint">-</span>}</Td>
                  <Td>
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <Where lat={v.in_lat} lng={v.in_lng} label={v.auto ? "Left" : "In"} />
                      {v.checked_out_at && !v.no_return && <Where lat={v.out_lat} lng={v.out_lng} label={v.auto ? "Back" : "Out"} />}
                    </span>
                  </Td>
                </tr>
              ))
            )}
          </Tbody>
        </TableShell>
      </Card>
    </div>
  );
}
