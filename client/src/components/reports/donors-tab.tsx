"use client";

// Donors: who is new and who came back in the period, how gifts are sized, and the lists worth acting on - donors who
// have gone quiet (to call or message) and first-time donors (to thank).

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { currency, number, shortDate } from "@/lib/format";
import { Avatar, Icon, SegmentedControl, StatTile } from "@/components/ui";
import { CsvButton, LoadingBlocks, NoData, Panel, RankedBars, downloadCsv, type Period } from "./shared";

interface Insights {
  donors: number;
  new_donors: number;
  returning_donors: number;
  bands: { label: string; count: number; total: number }[];
  all_time: { donors: number; repeat_donors: number; quiet_3m: number; quiet_6m: number; quiet_12m: number };
}
interface Donor {
  id: string;
  name: string;
  phone: string;
  city: string | null;
  state: string | null;
  gifts: number;
  total: number;
  first_at: string;
  last_at: string;
  last_amount: number;
}

function DonorList({ donors, capped, kind }: { donors: Donor[] | null; capped: boolean; kind: "quiet" | "new" }) {
  if (donors === null) return <LoadingBlocks n={2} />;
  if (!donors.length) return <p className="py-6 text-center text-sm text-ink-muted">{kind === "quiet" ? "No donors have gone quiet for this long." : "No first-time donors in this period."}</p>;
  return (
    <>
      <ul className="-mx-2 divide-y divide-line-soft">
        {donors.slice(0, 100).map((d) => (
          <li key={d.id}>
            <Link href={`/people/${d.id}`} className="flex items-center gap-3 rounded-control px-2 py-2.5 transition-colors hover:bg-sunken">
              <Avatar name={d.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-ink">{d.name}</span>
                <span className="block truncate text-xs text-ink-muted">
                  <span className="tabular-nums">{d.phone}</span>
                  {d.city || d.state ? ` · ${[d.city, d.state].filter(Boolean).join(", ")}` : ""}
                  {kind === "quiet" ? ` · last gave ${shortDate(d.last_at)}` : ` · first gift ${shortDate(d.first_at)}`}
                </span>
              </span>
              <span className="flex-none text-right text-sm tabular-nums text-ink">
                {currency(kind === "quiet" ? d.total : d.last_amount)}
                <span className="block text-xs text-ink-muted">{kind === "quiet" ? `${number(d.gifts)} ${d.gifts === 1 ? "gift" : "gifts"} in all` : "first gift"}</span>
              </span>
              <Icon name="chevronRight" size={14} className="flex-none text-ink-faint" />
            </Link>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-ink-muted">
        {donors.length > 100 ? `Showing 100 of ${number(donors.length)}${capped ? "+" : ""}. ` : ""}The CSV has all {capped ? "500 (the most)" : number(donors.length)}.
      </p>
    </>
  );
}

export function DonorsTab({ period }: { period: Period }) {
  const [ins, setIns] = useState<Insights | null>(null);
  const [fresh, setFresh] = useState<{ donors: Donor[]; capped: boolean } | null>(null);
  const [quietRaw, setQuietRaw] = useState<{ months: string; donors: Donor[]; capped: boolean } | null>(null);
  const [months, setMonths] = useState("6");
  // Loading is whenever what we hold is for another number of months.
  const quiet = quietRaw && quietRaw.months === months ? quietRaw : null;

  useEffect(() => {
    let live = true;
    const qs = `from=${period.from}&to=${period.to}`;
    apiClient.get<Insights>(`/api/reports/donors/insights?${qs}`).then((r) => live && setIns(r)).catch(() => live && setIns({ donors: 0, new_donors: 0, returning_donors: 0, bands: [], all_time: { donors: 0, repeat_donors: 0, quiet_3m: 0, quiet_6m: 0, quiet_12m: 0 } }));
    apiClient.get<{ donors: Donor[]; capped: boolean }>(`/api/reports/donors/new?${qs}`).then((r) => live && setFresh(r)).catch(() => live && setFresh({ donors: [], capped: false }));
    return () => {
      live = false;
    };
  }, [period.from, period.to]);

  useEffect(() => {
    let live = true;
    apiClient.get<{ donors: Donor[]; capped: boolean }>(`/api/reports/donors/quiet?months=${months}`).then((r) => live && setQuietRaw({ ...r, months })).catch(() => live && setQuietRaw({ months, donors: [], capped: false }));
    return () => {
      live = false;
    };
  }, [months]);

  const csv = (name: string, list: { donors: Donor[] } | null) => {
    if (!list) return;
    downloadCsv(name, ["Name", "Phone", "City", "State", "Gifts", "Total given (Rs)", "First gift", "Last gift", "Last amount (Rs)"], list.donors.map((d) => [d.name, d.phone, d.city, d.state, d.gifts, d.total, d.first_at?.slice(0, 10), d.last_at?.slice(0, 10), d.last_amount]));
  };

  if (!ins) return <LoadingBlocks />;
  const repeatShare = ins.all_time.donors ? Math.round((ins.all_time.repeat_donors / ins.all_time.donors) * 100) : 0;
  const newShare = ins.donors ? Math.round((ins.new_donors / ins.donors) * 100) : 0;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Donors in period" value={number(ins.donors)} icon="users" accent="brand" />
        <StatTile label="New donors" value={number(ins.new_donors)} sub={ins.donors ? `${newShare}% of donors` : undefined} icon="plus" accent="good" />
        <StatTile label="Returning donors" value={number(ins.returning_donors)} sub="gave before too" icon="refresh" />
        <StatTile label="Give again" value={`${repeatShare}%`} sub={`${number(ins.all_time.repeat_donors)} of ${number(ins.all_time.donors)} donors gave twice or more`} icon="trendUp" />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Gift sizes" hint="in the period">
          <RankedBars rows={ins.bands.map((b) => ({ label: b.label, total: b.total, count: b.count }))} empty="No gifts in this period." />
        </Panel>
        <Panel title="Gone quiet" hint="gave before, not since">
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              ["3 months", ins.all_time.quiet_3m],
              ["6 months", ins.all_time.quiet_6m],
              ["12 months", ins.all_time.quiet_12m],
            ].map(([label, n]) => (
              <div key={String(label)} className="rounded-control bg-sunken px-2 py-3">
                <div className="text-xl font-bold tabular-nums text-ink">{number(Number(n))}</div>
                <div className="text-xs text-ink-muted">{label}</div>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-ink-muted">Donors whose last gift is older than that. The list below is for calling or messaging them.</p>
        </Panel>
      </div>

      <Panel
        title="Donors gone quiet"
        hint="biggest givers first"
        action={
          <span className="flex items-center gap-2">
            <SegmentedControl
              options={[
                { value: "3", label: "3 mo" },
                { value: "6", label: "6 mo" },
                { value: "12", label: "12 mo" },
              ]}
              value={months}
              onChange={setMonths}
            />
            <CsvButton onClick={() => csv(`quiet-donors-${months}-months.csv`, quiet)} disabled={!quiet?.donors.length} />
          </span>
        }
      >
        <DonorList donors={quiet?.donors ?? null} capped={!!quiet?.capped} kind="quiet" />
      </Panel>

      <Panel title="New donors" hint="first ever gift is in the period" action={<CsvButton onClick={() => csv(`new-donors-${period.from}-to-${period.to}.csv`, fresh)} disabled={!fresh?.donors.length} />}>
        <DonorList donors={fresh?.donors ?? null} capped={!!fresh?.capped} kind="new" />
      </Panel>

      {ins.donors === 0 && ins.all_time.donors === 0 && <NoData title="No donors yet" message="Donor reports fill in as donations arrive." />}
    </div>
  );
}
