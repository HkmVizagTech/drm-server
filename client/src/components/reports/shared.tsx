"use client";

// Pieces the report tabs share: the period picker, a ranked bar list, a daily bar chart and the CSV download.

import { useMemo, useState } from "react";
import { currency, istDayPlus, istToday, number } from "@/lib/format";
import { Button, Card, EmptyState, Input, SegmentedControl, Skeleton } from "@/components/ui";

export interface Period {
  from: string;
  to: string;
}

type Preset = "month" | "last_month" | "30" | "90" | "year" | "custom";

const monthStart = (day: string) => `${day.slice(0, 8)}01`;

/** The days a preset means, as the temple counts them. */
function presetRange(p: Exclude<Preset, "custom">): Period {
  const today = istToday();
  if (p === "month") return { from: monthStart(today), to: today };
  if (p === "last_month") {
    const end = istDayPlus(-1, monthStart(today));
    return { from: monthStart(end), to: end };
  }
  if (p === "30") return { from: istDayPlus(-29, today), to: today };
  if (p === "90") return { from: istDayPlus(-89, today), to: today };
  // Financial year, April to March.
  const y = Number(today.slice(0, 4));
  const startYear = Number(today.slice(5, 7)) >= 4 ? y : y - 1;
  return { from: `${startYear}-04-01`, to: today };
}

/** The period every report on a tab is for: a preset, or two dates typed in. */
export function usePeriod(initial: Preset = "30"): { period: Period; picker: React.ReactNode } {
  const [preset, setPreset] = useState<Preset>(initial);
  const [custom, setCustom] = useState<Period>({ from: istDayPlus(-29, istToday()), to: istToday() });
  const period = useMemo(() => (preset === "custom" ? custom : presetRange(preset)), [preset, custom]);
  const picker = (
    <div className="flex flex-wrap items-center gap-3">
      <SegmentedControl
        options={[
          { value: "month", label: "This month" },
          { value: "last_month", label: "Last month" },
          { value: "30", label: "30 days" },
          { value: "90", label: "90 days" },
          { value: "year", label: "This year" },
          { value: "custom", label: "Dates" },
        ]}
        value={preset}
        onChange={(v) => setPreset(v as Preset)}
      />
      {preset === "custom" && (
        <span className="flex items-center gap-2 text-sm text-ink-muted">
          <Input type="date" value={custom.from} max={custom.to} onChange={(e) => e.target.value && setCustom({ ...custom, from: e.target.value })} className="!h-9 !w-40" aria-label="From" />
          to
          <Input type="date" value={custom.to} min={custom.from} max={istToday()} onChange={(e) => e.target.value && setCustom({ ...custom, to: e.target.value })} className="!h-9 !w-40" aria-label="To" />
        </span>
      )}
    </div>
  );
  return { period, picker };
}

/** Days written the way people say them: 14 Dec 2026. */
export function dayLabel(iso: string, withYear = false): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC" });
}

export function monthName(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", year: "2-digit", timeZone: "UTC" });
}

/** A ranked list: label, bar against the biggest, rupees and share. Used for seva, site, mode and campaign. */
export function RankedBars({ rows, empty }: { rows: { label: string; total: number; count: number }[]; empty: string }) {
  if (!rows.length) return <p className="px-1 py-6 text-center text-sm text-ink-muted">{empty}</p>;
  const max = Math.max(1, ...rows.map((r) => r.total));
  const sum = rows.reduce((s, r) => s + r.total, 0) || 1;
  return (
    <ul className="space-y-2.5">
      {rows.slice(0, 12).map((r) => (
        <li key={r.label}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate text-ink">{r.label}</span>
            <span className="flex-none tabular-nums text-ink">
              {currency(r.total)} <span className="text-ink-muted">· {Math.round((r.total / sum) * 100)}% · {number(r.count)}</span>
            </span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-neutral-100">
            <div className="h-full rounded-full bg-brand-500" style={{ width: `${Math.max(2, (r.total / max) * 100)}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** One column per day (or month): the shape of giving over the period. Quiet days are visible as gaps. */
export function SeriesBars({ rows, grain, from, to }: { rows: { label: string; total: number; count: number }[]; grain: "day" | "month"; from: string; to: string }) {
  const byKey = new Map(rows.map((r) => [String(r.label).slice(0, 10), r]));
  const keys: string[] = [];
  if (grain === "day") {
    for (let d = from; d <= to; d = istDayPlus(1, d)) keys.push(d);
  } else {
    for (let d = `${from.slice(0, 8)}01`; d <= to; ) {
      keys.push(d);
      const next = new Date(`${d}T00:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 1);
      d = next.toISOString().slice(0, 10);
    }
  }
  const data = keys.map((k) => ({ k, total: byKey.get(k)?.total ?? 0, count: byKey.get(k)?.count ?? 0 }));
  const max = Math.max(1, ...data.map((d) => d.total));
  const step = Math.ceil(data.length / 8);
  return (
    <div>
      <div className="flex h-40 items-end gap-[2px]" role="img" aria-label="Collections over the period">
        {data.map((d) => (
          <div key={d.k} className="group relative flex h-full min-w-0 flex-1 items-end" title={`${grain === "day" ? dayLabel(d.k, true) : monthName(d.k)}: ${currency(d.total)} from ${d.count} ${d.count === 1 ? "gift" : "gifts"}`}>
            <div className={`w-full rounded-t-sm ${d.total ? "bg-brand-500 group-hover:bg-brand-600" : "bg-neutral-100"}`} style={{ height: `${d.total ? Math.max(3, (d.total / max) * 100) : 2}%` }} />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[0.6875rem] text-ink-faint">
        {data.filter((_, i) => i % step === 0).map((d) => (
          <span key={d.k}>{grain === "day" ? dayLabel(d.k) : monthName(d.k)}</span>
        ))}
      </div>
    </div>
  );
}

export function Panel({ title, hint, children, action }: { title: string; hint?: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <Card className="min-w-0">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold text-ink">
          {title} {hint && <span className="text-sm font-normal text-ink-muted">{hint}</span>}
        </h3>
        {action}
      </div>
      {children}
    </Card>
  );
}

export function LoadingBlocks({ n = 3 }: { n?: number }) {
  return (
    <div className="space-y-3">
      {Array.from({ length: n }, (_, i) => (
        <Skeleton key={i} className="h-24 w-full" />
      ))}
    </div>
  );
}

export function NoData({ title, message }: { title: string; message: string }) {
  return (
    <Card padded={false}>
      <EmptyState icon="chart" title={title} message={message} />
    </Card>
  );
}

/** Save what is on screen as a spreadsheet-ready CSV. */
export function downloadCsv(filename: string, header: string[], rows: (string | number | null | undefined)[][]) {
  const cell = (v: string | number | null | undefined) => {
    const t = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const text = [header, ...rows].map((r) => r.map(cell).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function CsvButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <Button variant="secondary" size="sm" icon="download" onClick={onClick} disabled={disabled}>
      Download CSV
    </Button>
  );
}
