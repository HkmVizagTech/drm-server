"use client";

// Collections: what came in over the period, against the period before it, and where it came from.

import { useEffect, useState } from "react";
import { apiClient } from "@/lib/api";
import { currency, number } from "@/lib/format";
import { StatTile } from "@/components/ui";
import { CsvButton, LoadingBlocks, NoData, Panel, RankedBars, SeriesBars, downloadCsv, dayLabel, type Period } from "./shared";

interface Row {
  label: string;
  total: number;
  count: number;
  donors: number;
}
interface Totals {
  total: number;
  count: number;
  donors: number;
}
interface Collections {
  range: { from: string; to: string; days: number; prevFrom: string; prevTo: string };
  grain: "day" | "month";
  now: Totals;
  prev: Totals;
  series: { label: string; total: number; count: number }[];
  byPurpose: Row[];
  bySite: Row[];
  byMode: Row[];
  byCampaign: Row[];
  byType: Row[];
}

const SITE: Record<string, string> = { hkmv: "HKM Vizag website", annadan: "Annadanam site", tsc: "TSC" };
const nice = (rows: Row[], map: Record<string, string> = {}) => rows.map((r) => ({ ...r, label: map[r.label] ?? r.label }));

export function CollectionsTab({ period }: { period: Period }) {
  const [data, setData] = useState<Collections | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    apiClient
      .get<Collections>(`/api/reports/collections?from=${period.from}&to=${period.to}`)
      .then((r) => live && setData(r))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [period.from, period.to]);

  if (failed) return <NoData title="Could not load" message="Try again in a moment." />;
  if (!data) return <LoadingBlocks />;
  const avg = data.now.count ? data.now.total / data.now.count : 0;
  const prevAvg = data.prev.count ? data.prev.total / data.prev.count : 0;
  const vs = `vs ${dayLabel(data.range.prevFrom)} - ${dayLabel(data.range.prevTo)}`;

  function save() {
    if (!data) return;
    const section = (name: string, rows: Row[]) => rows.map((r) => [name, r.label, r.total, r.count, r.donors]);
    downloadCsv(
      `collections-${data.range.from}-to-${data.range.to}.csv`,
      ["Breakdown", "Name", "Amount (Rs)", "Gifts", "Donors"],
      [
        ...section("Seva", data.byPurpose),
        ...section("Site", nice(data.bySite, SITE)),
        ...section("Payment mode", data.byMode),
        ...section("Campaign", data.byCampaign),
        ...section("Type", data.byType),
      ]
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Collected" value={currency(data.now.total)} icon="rupee" accent="brand" delta={{ current: data.now.total, previous: data.prev.total, label: vs }} />
        <StatTile label="Gifts" value={number(data.now.count)} icon="receipt" delta={{ current: data.now.count, previous: data.prev.count, label: vs }} />
        <StatTile label="Donors" value={number(data.now.donors)} icon="users" delta={{ current: data.now.donors, previous: data.prev.donors, label: vs }} />
        <StatTile label="Average gift" value={currency(Math.round(avg))} icon="trendUp" delta={{ current: avg, previous: prevAvg, label: vs }} />
      </div>

      {data.now.count === 0 ? (
        <NoData title="No donations in this period" message="Pick a longer period above." />
      ) : (
        <>
          <Panel title="Collections" hint={data.grain === "day" ? "per day" : "per month"} action={<CsvButton onClick={save} />}>
            <SeriesBars rows={data.series} grain={data.grain} from={data.range.from} to={data.range.to} />
          </Panel>
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="By seva" hint="what the money was for">
              <RankedBars rows={data.byPurpose} empty="No data." />
            </Panel>
            <Panel title="By campaign" hint="from the link's campaign tag">
              <RankedBars rows={data.byCampaign} empty="No data." />
            </Panel>
            <Panel title="By site">
              <RankedBars rows={nice(data.bySite, SITE)} empty="No data." />
            </Panel>
            <Panel title="By payment mode">
              <RankedBars rows={data.byMode} empty="No data." />
            </Panel>
            <Panel title="One-time and recurring">
              <RankedBars rows={data.byType} empty="No data." />
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
