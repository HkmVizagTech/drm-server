"use client";

// Charts are hand-rolled SVG rather than a charting library: the dashboard
// needs exactly two forms, and adding a runtime dependency (plus its React 19
// compatibility risk) to draw a dozen rectangles isn't a trade worth making.
//
// Design rules applied here:
//   * Single measure => ONE hue, taken from the brand ramp. Colouring each
//     column or category differently would spend the identity channel
//     re-encoding what bar length already shows.
//   * Hover is not optional on an interactive chart - and neither is the
//     keyboard: every column is focusable and announces the same figures a
//     hover shows, so a tooltip enhances the chart rather than gating it.
//   * Axes and gridlines are recessive; the data is the loudest ink.
//   * Values are direct-labelled where they earn it, so no figure on this
//     dashboard is reachable only by holding a mouse still.

import { useId, useState } from "react";
import { currency, currencyCompact, monthLabel, number, titleCase } from "@/lib/format";
import { EmptyState } from "@/components/ui";

/* ------------------------------------------------- monthly trend (columns) */

// Geometry is in user units on a fixed viewBox, so the whole chart scales with
// the card. padT leaves room for the direct label that sits ON TOP of the
// tallest column, and padB for the month names - a plot sized to the bars
// alone pushes its own axis out of the box.
const W = 720;
const H = 260;
const PAD_L = 48;
const PAD_R = 10;
const PAD_T = 24;
const PAD_B = 30;
const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;

/**
 * Round an axis maximum up to a number a person can divide by eye.
 *
 * Scaling straight off the largest month gives ticks like ₹3.7L and ₹1.8L,
 * which are unreadable as a scale - you cannot tell at a glance whether a
 * column is two thirds of the way up. The multipliers are the ones that stay
 * clean when quartered, so every gridline lands on a round figure.
 */
function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const n = value / magnitude;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 4 : n <= 5 ? 5 : 10;
  return step * magnitude;
}

/**
 * A smooth line through the points, as one SVG path. Never dips below the baseline: a spline can overshoot
 * between a high month and a zero month, and a negative donation total would be a lie.
 */
function smoothPath(pts: { x: number; y: number }[], floor: number): string {
  if (pts.length === 1) return `M${pts[0].x} ${pts[0].y}`;
  const t = 0.18; // how round the curve is; small keeps it honest
  let d = `M${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const c1y = Math.min(floor, p1.y + (p2.y - p0.y) * t);
    const c2y = Math.min(floor, p2.y - (p3.y - p1.y) * t);
    d += ` C${p1.x + (p2.x - p0.x) * t} ${c1y} ${p2.x - (p3.x - p1.x) * t} ${c2y} ${p2.x} ${p2.y}`;
  }
  return d;
}

export function MonthlyTrendChart({
  data,
}: {
  data: { month: string; total: number; count: number }[];
}) {
  const [active, setActive] = useState<number | null>(null);
  const gradId = useId().replace(/:/g, "");

  if (!data.length) {
    return (
      <ChartEmpty
        title="No donations yet"
        message="The last 12 months show here."
      />
    );
  }

  const max = niceCeil(Math.max(...data.map((d) => d.total), 0));
  const slot = PLOT_W / data.length;
  const base = PAD_T + PLOT_H;

  // Three quiet gridlines: zero, half, top. More is clutter on a chart this size.
  const ticks = [0, 0.5, 1].map((f) => ({ value: max * f, y: base - PLOT_H * f }));

  const columnY = (total: number) => base - Math.max(0, (total / max) * PLOT_H);
  const pts = data.map((d, i) => ({ x: PAD_L + slot * i + slot / 2, y: columnY(d.total) }));
  const line = smoothPath(pts, base);
  const area = `${line} L${pts[pts.length - 1].x} ${base} L${pts[0].x} ${base} Z`;

  const hovered = active === null ? null : data[active];

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="group" aria-label="Donations per month, last 12 months">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: "var(--brand-600)", stopOpacity: 0.22 }} />
            <stop offset="100%" style={{ stopColor: "var(--brand-600)", stopOpacity: 0 }} />
          </linearGradient>
        </defs>

        {ticks.map((t) => (
          <g key={t.y}>
            <line x1={PAD_L} x2={W - PAD_R} y1={t.y} y2={t.y} className="stroke-line-soft" strokeWidth={1} strokeDasharray={t.value === 0 ? undefined : "3 4"} />
            <text x={PAD_L - 10} y={t.y + 3.5} textAnchor="end" fontSize={10.5} className="fill-ink-faint tabular-nums">
              {currencyCompact(t.value)}
            </text>
          </g>
        ))}

        <path d={area} fill={`url(#${gradId})`} pointerEvents="none" />
        <path d={line} fill="none" className="stroke-brand-600" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" pointerEvents="none" />

        {active !== null && (
          <g pointerEvents="none">
            <line x1={pts[active].x} x2={pts[active].x} y1={PAD_T} y2={base} className="stroke-line" strokeWidth={1} />
            <circle cx={pts[active].x} cy={pts[active].y} r={5} className="fill-surface stroke-brand-600" strokeWidth={2.25} />
          </g>
        )}

        {data.map((d, i) => {
          const donations = `${number(d.count)} ${d.count === 1 ? "donation" : "donations"}`;
          return (
            <g key={d.month}>
              {/* Full-height hit target, and the only focusable thing in the plot: a quiet month is impossible
                  to hover, and the aria-label is what makes every figure reachable without the tooltip. */}
              <rect
                x={PAD_L + slot * i}
                y={PAD_T}
                width={slot}
                height={PLOT_H}
                fill="transparent"
                tabIndex={0}
                role="img"
                aria-label={`${monthLabel(d.month, true)}: ${currency(d.total)} from ${donations}`}
                onMouseEnter={() => setActive(i)}
                onMouseLeave={() => setActive(null)}
                onFocus={() => setActive(i)}
                onBlur={() => setActive(null)}
              />
              <text x={pts[i].x} y={H - 8} textAnchor="middle" fontSize={10.5} fontWeight={active === i ? 600 : 400} className={active === i ? "fill-ink" : "fill-ink-muted"} pointerEvents="none">
                {monthLabel(d.month)}
              </text>
            </g>
          );
        })}
      </svg>

      {hovered && active !== null && (() => {
        // Anchored to the point's own geometry so the readout stays attached to it at any width, and flipped
        // near the edges instead of clamped so it can never spill out of the card.
        const x = pts[active].x / W;
        const alignX = x < 0.2 ? "0" : x > 0.8 ? "-100%" : "-50%";
        const alignY = pts[active].y < PAD_T + PLOT_H * 0.3 ? "14px" : "calc(-100% - 12px)";
        return (
          <div
            className="pointer-events-none absolute z-10 max-w-48 whitespace-nowrap rounded-control bg-ink px-2.5 py-1.5 text-xs text-white shadow-float"
            style={{ left: `${x * 100}%`, top: `${(pts[active].y / H) * 100}%`, transform: `translate(${alignX}, ${alignY})` }}
          >
            <div className="font-semibold tabular-nums">{currency(hovered.total)}</div>
            <div className="text-white/70">
              {monthLabel(hovered.month, true)} · <span className="tabular-nums">{number(hovered.count)}</span>{" "}
              {hovered.count === 1 ? "donation" : "donations"}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

/* --------------------------------------------- category breakdown (h-bars) */

// Horizontal bars, because category names are words - rotating them under
// vertical columns to fit is a readability tax with no upside.
//
// No tooltip here, deliberately: every row already carries its rupee figure
// and its share as text, so there is nothing a hover could reveal. The hover
// is emphasis only, and it is pure CSS - a React state update per row the
// pointer crosses buys nothing when the only change is a colour.
export function CategoryBars({
  data,
  labelKey,
  valueKey,
}: {
  data: Record<string, string | number>[];
  labelKey: string;
  valueKey: string;
}) {
  if (!data.length) {
    return <ChartEmpty title="No donations yet" message="Donations by purpose show here." />;
  }

  const max = Math.max(...data.map((d) => Number(d[valueKey])), 1);
  const total = data.reduce((sum, d) => sum + Number(d[valueKey]), 0);

  return (
    <div className="space-y-2.5">
      {data.map((d) => {
        const value = Number(d[valueKey]);
        const pct = (value / max) * 100;
        const share = total ? (value / total) * 100 : 0;
        return (
          <div key={String(d[labelKey])} className="group">
            <div className="mb-1 flex items-baseline justify-between gap-3">
              <span className="truncate text-xs font-medium text-ink-soft">
                {titleCase(String(d[labelKey]))}
              </span>
              {/* Direct label - the value is always readable without hovering
                  or measuring the bar against an axis. */}
              <span className="flex-none text-xs tabular-nums text-ink-muted">
                {currency(value)}
                <span className="ml-1.5 text-ink-faint">{share.toFixed(0)}%</span>
              </span>
            </div>
            {/* The unfilled track is a lighter step of the same ramp rather
                than the page's blue, so the whole bar reads as one scale
                instead of a green thing sitting in a blue slot. */}
            <div className="h-1.5 overflow-hidden rounded-pill bg-neutral-100">
              <div
                className="h-full rounded-pill bg-brand-600 transition-colors group-hover:bg-brand-700"
                style={{ width: `${Math.max(pct, 1.5)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// An empty chart drawn as a dashed grey box reads as a panel that failed to
// load. EmptyState is the shape the rest of the product uses to say "this is a
// state, not a breakage", so a blank dashboard says it the same way.
function ChartEmpty({ title, message }: { title: string; message: string }) {
  return <EmptyState icon="chart" title={title} message={message} />;
}
