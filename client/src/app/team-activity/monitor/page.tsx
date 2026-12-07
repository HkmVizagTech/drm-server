"use client";

// Caller monitor (admin): are the callers really on the phone?
//
// Team activity counts what callers LOGGED. This starts from the phone's own call log and sets it beside what was
// logged and recorded, then says in plain words who needs a look (server: routes/callerMonitor.ts).

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { clockTime, dateTime, istDayPlus, istToday, number, relativeDate } from "@/lib/format";
import {
  Alert,
  Badge,
  Button,
  buttonSecondary,
  Card,
  EmptyState,
  PageHeader,
  SkeletonRows,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
} from "@/components/ui";

interface Caller {
  id: string;
  name: string;
  status: "live" | "idle" | "not_started" | "before_hours" | null;
  minutes_since_last_call: number | null;
  calls: number;
  dialled: number;
  received: number;
  talked: number;
  talk_seconds: number;
  short_calls: number;
  first_call_at: string | null;
  last_call_at: string | null;
  idle_gaps: number;
  longest_gap_minutes: number;
  logged: number;
  logged_by_hand: number;
  claimed_connected_short: number;
  dialled_not_logged: number;
  rec_uploaded: number;
  rec_missing: number;
  rec_listened: number;
  devices: number;
  last_sync_at: string | null;
  hours_since_sync: number | null;
}
interface MonitorData {
  from: string;
  to: string;
  today: boolean;
  callers: Caller[];
  alerts: { user_id: string; name: string; severity: "high" | "warn"; text: string }[];
  review: { call_id: string; caller: string; donor: string | null; phone: string; started_at: string; duration_seconds: number; why: string }[];
  talked_seconds: number;
  short_seconds: number;
}

const minutes = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m` : `${Math.round(s / 60)}m`);

function Status({ c }: { c: Caller }) {
  if (c.status === "live") return <Badge tone="good" dot>Calling now</Badge>;
  if (c.status === "idle") return <Badge tone="warn" dot>Last call {c.minutes_since_last_call}m ago</Badge>;
  if (c.status === "not_started") return <Badge tone="danger" dot>Not started</Badge>;
  if (c.status === "before_hours") return <Badge tone="neutral">Before 10:00</Badge>;
  return null;
}

export default function CallerMonitorPage() {
  const today = istToday();
  const [range, setRange] = useState<{ label: string; from: string; to: string }>({ label: "Today", from: today, to: today });
  const [data, setData] = useState<MonitorData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiClient.get<MonitorData>(`/api/caller-monitor?from=${range.from}&to=${range.to}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);

  // Today refreshes by itself, so the page can stay open on the admin's screen.
  useEffect(() => {
    if (!data?.today) return;
    const t = setInterval(() => void load(), 60000);
    return () => clearInterval(t);
  }, [data?.today, load]);

  const presets = [
    { label: "Today", from: today, to: today },
    { label: "Yesterday", from: istDayPlus(-1), to: istDayPlus(-1) },
    { label: "7 days", from: istDayPlus(-6), to: today },
    { label: "30 days", from: istDayPlus(-29), to: today },
  ];

  return (
    <div>
      <PageHeader
        eyebrow="Team"
        title="Caller monitor"
        subtitle="The phone's own call log, set beside what callers logged and what was recorded."
        actions={
          <Link href="/team-activity" className={buttonSecondary}>
            Team activity
          </Link>
        }
      />
      {error && <Alert tone="danger">{error}</Alert>}

      <div className="mb-3 flex flex-wrap gap-1.5">
        {presets.map((p) => (
          <Button key={p.label} size="sm" variant={p.label === range.label ? "primary" : "secondary"} onClick={() => setRange(p)}>
            {p.label}
          </Button>
        ))}
      </div>

      {/* The alerts first: this is what the admin came for. */}
      {data && (
        <Card className="mb-4">
          <p className="mb-2 font-medium text-ink">{data.alerts.length ? `${data.alerts.length} to look at` : "Nothing to flag"}</p>
          {!data.alerts.length ? (
            <p className="text-sm text-ink-muted">No problems found in this time.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {data.alerts.map((a, i) => (
                <li key={i} className="flex items-start gap-2">
                  <Badge tone={a.severity === "high" ? "danger" : "warn"}>{a.severity === "high" ? "Check" : "Note"}</Badge>
                  <span>
                    <span className="font-medium text-ink">{a.name}</span> <span className="text-ink-muted">{a.text}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      <TableShell>
        <Thead>
          <Th>Caller</Th>
          <Th align="right">Calls on the phone</Th>
          <Th align="right">Talked (30s+)</Th>
          <Th align="right">Under 10s</Th>
          <Th>First – last call</Th>
          <Th align="right">Breaks</Th>
          <Th align="right">Logged in DRM</Th>
          <Th align="right">Recordings</Th>
          <Th>Phone</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={5} cols={9} />
        ) : !data.callers.length ? (
          <tbody>
            <tr>
              <td colSpan={9}>
                <EmptyState icon="phone" title="No callers" message="No active callers or phone calls in this time." />
              </td>
            </tr>
          </tbody>
        ) : (
          <Tbody>
            {data.callers.map((c) => (
              <tr key={c.id}>
                <Td>
                  <span className="font-medium text-ink">{c.name}</span>
                  <span className="mt-0.5 block">
                    <Status c={c} />
                  </span>
                </Td>
                <Td align="right">
                  <span className="font-medium text-ink">{number(c.calls)}</span>
                  <span className="block text-2xs text-ink-faint">{number(c.dialled)} dialled · {number(c.received)} received</span>
                </Td>
                <Td align="right">
                  <span className="font-medium text-ink">{number(c.talked)}</span>
                  <span className="block text-2xs text-ink-faint">{minutes(c.talk_seconds)}</span>
                </Td>
                <Td align="right" className={c.dialled >= 10 && c.short_calls / c.dialled >= 0.4 ? "font-medium text-warn" : ""}>
                  {number(c.short_calls)}
                </Td>
                <Td className="text-xs text-ink-muted">
                  {c.first_call_at ? `${clockTime(c.first_call_at)} – ${clockTime(c.last_call_at)}` : "—"}
                </Td>
                <Td align="right" className="text-xs text-ink-muted">
                  {c.idle_gaps ? `${c.idle_gaps} (longest ${c.longest_gap_minutes}m)` : "—"}
                </Td>
                <Td align="right">
                  {number(c.logged)}
                  {c.logged_by_hand > 0 && <span className="block text-2xs font-medium text-danger">{c.logged_by_hand} by hand</span>}
                  {c.claimed_connected_short > 0 && <span className="block text-2xs font-medium text-danger">{c.claimed_connected_short} answered, but under 10s</span>}
                  {c.dialled_not_logged > 0 && <span className="block text-2xs text-ink-faint">{c.dialled_not_logged} dialled, not logged</span>}
                </Td>
                <Td align="right">
                  {number(c.rec_uploaded)}
                  <span className="block text-2xs text-ink-faint">{c.rec_listened} listened</span>
                  {c.rec_missing > 0 && <span className="block text-2xs font-medium text-warn">{c.rec_missing} missing</span>}
                </Td>
                <Td className="text-xs text-ink-muted">
                  {c.devices === 0 ? <span className="text-warn">No phone linked</span> : c.last_sync_at ? `Synced ${relativeDate(c.last_sync_at)}` : "Never synced"}
                </Td>
              </tr>
            ))}
          </Tbody>
        )}
      </TableShell>

      {data && (
        <div className="mt-6">
          <p className="mb-2 font-medium text-ink">Recordings to listen to first</p>
          <p className="mb-2 text-sm text-ink-muted">
            Calls marked answered that were short come first, then the newest recordings nobody has heard.
          </p>
          <TableShell>
            <Thead>
              <Th>Call</Th>
              <Th>Caller</Th>
              <Th>Donor</Th>
              <Th align="right">Length</Th>
              <Th>Why</Th>
              <Th align="right">Listen</Th>
            </Thead>
            {!data.review.length ? (
              <tbody>
                <tr>
                  <td colSpan={6}>
                    <EmptyState icon="phone" title="Nothing to listen to" message="Every recording in this time has been heard, or none has arrived yet." />
                  </td>
                </tr>
              </tbody>
            ) : (
              <Tbody>
                {data.review.map((r) => (
                  <tr key={r.call_id}>
                    <Td className="text-xs text-ink-muted">{dateTime(r.started_at)}</Td>
                    <Td className="font-medium text-ink">{r.caller}</Td>
                    <Td>
                      {r.donor || "—"}
                      <span className="block text-2xs tabular-nums text-ink-faint">{r.phone}</span>
                    </Td>
                    <Td align="right">{minutes(r.duration_seconds)}</Td>
                    <Td>
                      <Badge tone={r.why.startsWith("Marked") ? "danger" : "neutral"}>{r.why}</Badge>
                    </Td>
                    <Td align="right">
                      <Link href={`/calling/recordings/${r.call_id}`} className={buttonSecondary}>
                        Listen
                      </Link>
                    </Td>
                  </tr>
                ))}
              </Tbody>
            )}
          </TableShell>
        </div>
      )}
    </div>
  );
}
