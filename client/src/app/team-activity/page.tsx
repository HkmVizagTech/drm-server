"use client";

// Team activity: what each telecaller actually did, day by day. Admin only.
//
// Everything on this page is read from what DRM already records when callers work - the call
// log, the phone app, follow-ups and money credited - so it is only as complete as callers'
// logging. A call nobody logs is not here, and talk time is only real when it came from the
// phone app; a duration a caller typed is shown separately, as typed.

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { apiClient, isAbort } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { clockTime, currency, istDayPlus, istToday, number, shortDate } from "@/lib/format";
import { ExportButton } from "@/components/export-button";
import { RecordingPlayer } from "@/components/calls/recording-player";
import {
  Alert,
  Badge,
  Button,
  buttonSecondary,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SkeletonRows,
  StatTile,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
} from "@/components/ui";

interface Caller {
  id: string;
  name: string;
  role: string;
  last_login_at: string | null;
  calls: number;
  connected: number;
  unanswered: number;
  answered_pct: number | null;
  talk_real_seconds: number;
  talk_logged_seconds: number;
  first_call_at: string | null;
  last_call_at: string | null;
  active_minutes: number;
  idle_gaps: number;
  longest_gap_minutes: number;
  seva_wall_calls: number;
  patron_calls: number;
  inbound_calls: number;
  donors_reached: number;
  overdue_followups: number;
  due_today_followups: number;
  untouched_leads: number;
  raised: number;
  raised_verified: number;
  raised_awaiting: number;
  credits: number;
  links_sent: number;
  active_days: number;
  trend_7d: number[];
  status: "live" | "idle" | "not_started" | "before_hours" | null;
  minutes_since_last_call: number | null;
}

interface Overview {
  date: string;
  from: string;
  to: string;
  single: boolean;
  today: boolean;
  callers: Caller[];
  totals: {
    callers: number;
    working_now: number;
    not_started: number;
    calls: number;
    connected: number;
    talk_real_seconds: number;
    talk_logged_seconds: number;
    raised: number;
    raised_verified: number;
    raised_awaiting: number;
    overdue_followups: number;
    untouched_leads: number;
  };
}

interface Credit {
  id: string;
  occurred_at: string;
  amount: number;
  kind: "qr" | "link" | "lead" | "offline" | "manual";
  note: string | null;
  verified_at: string | null;
  donor_name: string | null;
  phone: string | null;
}

interface Lifetime {
  callers: { user_id: string; name: string; active: boolean; raised: number; verified: number; awaiting: number; credits: number; first_on: string; last_on: string }[];
  totals: { raised: number; verified: number; awaiting: number; credits: number };
}

interface Monthly {
  month: string;
  callers: { user_id: string; name: string; active: boolean; raised: number; verified: number; awaiting: number; credits: number; days_with_credits: number }[];
  totals: { raised: number; verified: number; awaiting: number; credits: number };
}

/** How the money was raised, in words a person reading the report would use. */
const KIND_LABEL: Record<Credit["kind"], string> = {
  qr: "QR shared",
  link: "Donation link",
  lead: "Lead converted",
  offline: "Collected offline",
  manual: "Added by admin",
};

interface Detail {
  caller: { id: string; name: string };
  date: string;
  from: string;
  to: string;
  single: boolean;
  timeline_capped: boolean;
  days: { date: string; calls: number; connected: number; raised: number }[];
  money: {
    raised: number;
    verified: number;
    awaiting: number;
    credits: number;
    by_kind: { kind: Credit["kind"]; raised: number; n: number; verified: number }[];
    list: Credit[];
    list_capped: boolean;
  };
  timeline: {
    id: string;
    occurred_at: string;
    direction: string | null;
    outcome: string | null;
    disposition: string | null;
    connected: boolean | null;
    duration_seconds: number | null;
    source: string;
    note: string | null;
    recording_url: string | null;
    lead_id: string | null;
    donor_name: string | null;
    phone: string | null;
  }[];
  hourly: { hour: number; calls: number; connected: number }[];
  outcomes: { outcome: string; n: number }[];
  sessions: { id: string; started_at: string; ended_at: string | null; calls_logged: number; connected: number }[];
}

/** 125 -> "2h 05m", 40 -> "40m". */
const minutes = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`);
// Talk time exactly as it was: 34 seconds is "34s", never rounded to a minute.
const fromSeconds = (s: number) => {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  if (h) return `${h}h ${m}m ${sec}s`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
};

/** Seven small bars, oldest first, the last being the day shown. */
function Spark({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  return (
    <div className="flex h-7 items-end gap-0.5" aria-label={`Last 7 days: ${values.join(", ")}`}>
      {values.map((v, i) => (
        <span
          key={i}
          title={`${v} call${v === 1 ? "" : "s"}`}
          className={`w-1.5 rounded-sm ${i === values.length - 1 ? "bg-brand-600" : "bg-brand-300"}`}
          style={{ height: `${Math.max(8, Math.round((v / max) * 100))}%`, opacity: v ? 1 : 0.3 }}
        />
      ))}
    </div>
  );
}

function StatusChip({ c }: { c: Caller }) {
  switch (c.status) {
    case "live":
      return <Badge tone="good" dot>Calling now</Badge>;
    case "idle":
      return <Badge tone="warn" dot>Idle {minutes(c.minutes_since_last_call ?? 0)}</Badge>;
    case "not_started":
      return <Badge tone="danger" dot>Not started</Badge>;
    case "before_hours":
      return <Badge tone="neutral" dot>Before hours</Badge>;
    default:
      return null;
  }
}

export default function TeamActivityPage() {
  const { user } = useAuth();
  const [from, setFrom] = useState(istToday());
  const [to, setTo] = useState(istToday());
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Caller | null>(null);
  const [life, setLife] = useState<Lifetime | null>(null);
  useEffect(() => {
    apiClient.get<Lifetime>("/api/crm/team-activity/lifetime").then(setLife).catch(() => undefined);
  }, []);

  const [month, setMonth] = useState(istToday().slice(0, 7));
  const [monthly, setMonthly] = useState<Monthly | null>(null);
  useEffect(() => {
    if (!/^\d{4}-\d{2}$/.test(month)) return;
    setMonthly(null);
    apiClient.get<Monthly>(`/api/crm/team-activity/monthly?month=${month}`).then(setMonthly).catch(() => undefined);
  }, [month]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setData(await apiClient.get<Overview>(`/api/crm/team-activity?from=${from}&to=${to}`, { signal }));
        setError(null);
      } catch (e) {
        if (isAbort(e)) return;
        setError((e as Error).message);
      }
    },
    [from, to]
  );

  useEffect(() => {
    setData(null);
    const c = new AbortController();
    void load(c.signal);
    // A window that reaches today keeps itself fresh; one that is entirely in the past does not change.
    const t = to === istToday() ? setInterval(() => void load(), 60_000) : null;
    return () => {
      c.abort();
      if (t) clearInterval(t);
    };
  }, [load, to]);

  const rows = useMemo(
    () => [...(data?.callers ?? [])].sort((a, b) => b.raised - a.raised || b.calls - a.calls || a.name.localeCompare(b.name)),
    [data]
  );
  const today = istToday();
  const single = from === to;
  const isToday = single && to === today;
  const label = single ? shortDate(from) : `${shortDate(from)} - ${shortDate(to)}`;

  // Quick choices. A range always ends today or earlier; "this month" runs from the 1st to today.
  const monthStart = `${today.slice(0, 7)}-01`;
  const lastMonthEnd = istDayPlus(-1, monthStart);
  const presets: { label: string; from: string; to: string }[] = [
    { label: "Today", from: today, to: today },
    { label: "Yesterday", from: istDayPlus(-1, today), to: istDayPlus(-1, today) },
    { label: "Last 7 days", from: istDayPlus(-6, today), to: today },
    { label: "Last 30 days", from: istDayPlus(-29, today), to: today },
    { label: "This month", from: monthStart, to: today },
    { label: "Last month", from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
    { label: "This year", from: `${today.slice(0, 4)}-01-01`, to: today },
  ];
  const choose = (a: string, b: string) => {
    setFrom(a);
    setTo(b);
  };

  if (user && user.role !== "admin") {
    return <EmptyState icon="shield" title="Admins only" message="This page shows every caller's activity and is for admins." />;
  }

  const t = data?.totals;
  const answeredPct = t && t.calls ? Math.round((t.connected / t.calls) * 100) : null;

  return (
    <div>
      <PageHeader
        title="Team activity"
        subtitle="What each caller did, from the call log. Every answered call counts, whether the caller rang the donor or the donor rang them, and every call to the same donor counts again. A call that is not logged in DRM is not counted, and talk time is real only for calls made through the phone app."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link href="/team-activity/monitor" className={buttonSecondary}>
              Caller monitor
            </Link>
            <ExportButton path="/crm/team-activity/export" params={{ from, to }} filename={`team-activity-${from}${single ? "" : `-to-${to}`}`} />
          </div>
        }
      />

      <div className="mb-3 flex flex-wrap gap-1.5">
        {presets.map((p) => {
          const on = p.from === from && p.to === to;
          return (
            <Button key={p.label} size="sm" variant={on ? "primary" : "secondary"} onClick={() => choose(p.from, p.to)}>
              {p.label}
            </Button>
          );
        })}
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className="text-sm text-ink-muted">From</span>
        <Input
          type="date"
          value={from}
          max={to}
          aria-label="From date"
          onChange={(e) => e.target.value && setFrom(e.target.value)}
          className="w-40"
        />
        <span className="text-sm text-ink-muted">to</span>
        <Input
          type="date"
          value={to}
          min={from}
          max={today}
          aria-label="To date"
          onChange={(e) => e.target.value && setTo(e.target.value)}
          className="w-40"
        />
        <span className="ml-1 text-sm font-medium text-ink">{label}</span>
      </div>

      {error && (
        <div className="mb-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}

      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label={isToday ? "Calling now" : "Callers"}
          value={t ? (isToday ? `${t.working_now} of ${t.callers}` : t.callers) : "-"}
          sub={isToday && t ? `${t.not_started} not started yet` : undefined}
          accent={isToday && t && t.not_started > 0 ? "warn" : "brand"}
          icon="phone"
          loading={!t}
        />
        <StatTile
          label="Calls made"
          value={t ? number(t.calls) : "-"}
          icon="phoneOutgoing"
          loading={!t}
        />
        <StatTile
          label="Answered"
          value={t ? `${number(t.connected)}${answeredPct !== null ? ` (${answeredPct}%)` : ""}` : "-"}
          accent="good"
          icon="checkCircle"
          loading={!t}
        />
        <StatTile
          label="Talk time"
          value={t ? fromSeconds(t.talk_real_seconds) : "-"}
          sub={t && t.talk_logged_seconds ? `+ ${fromSeconds(t.talk_logged_seconds)} typed by callers` : "From the phone app"}
          icon="clock"
          loading={!t}
        />
        <StatTile
          label="Money raised"
          value={t ? currency(t.raised) : "-"}
          sub={t && t.raised ? `${currency(t.raised_verified)} verified · ${currency(t.raised_awaiting)} not checked yet` : "Credited to callers"}
          icon="rupee"
          accent="brand"
          loading={!t}
        />
        <StatTile
          label="Raised, all time"
          value={life ? currency(life.totals.raised) : "-"}
          sub={life ? `${number(life.totals.credits)} credits · ${currency(life.totals.awaiting)} not checked yet` : "All callers, since the start"}
          icon="rupee"
          accent="brand"
          loading={!life}
        />
        <StatTile
          label="Follow-ups overdue"
          value={t ? number(t.overdue_followups) : "-"}
          sub="Right now, not for the day chosen"
          accent={t && t.overdue_followups > 0 ? "danger" : "default"}
          icon="calendar"
          loading={!t}
        />
        <StatTile
          label="Leads never called"
          value={t ? number(t.untouched_leads) : "-"}
          sub="Assigned to callers, right now"
          accent={t && t.untouched_leads > 0 ? "warn" : "default"}
          icon="users"
          loading={!t}
        />
      </div>

      <TableShell>
        <Thead>
          <Th>Caller</Th>
          <Th>Calls</Th>
          <Th>Answered</Th>
          <Th>Talk time</Th>
          <Th>{single ? "First - last call" : "Last call"}</Th>
          <Th>Active / breaks</Th>
          <Th align="right">Donors reached</Th>
          <Th align="right">Overdue</Th>
          <Th align="right">Never called</Th>
          <Th align="right">Raised</Th>
          <Th>7 days</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={5} cols={11} />
        ) : (
          <Tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={11}>
                  <EmptyState icon="users" title="No callers yet" message="Add callers in Team and their activity shows here." />
                </td>
              </tr>
            ) : (
              rows.map((c) => (
                <tr key={c.id} className="cursor-pointer" onClick={() => setOpen(c)}>
                  <Td>
                    <span className="font-medium text-ink">{c.name}</span>
                    <span className="mt-1 block">
                      <StatusChip c={c} />
                    </span>
                    {!single && (
                      <span className="block text-xs text-ink-muted">
                        {c.active_days} day{c.active_days === 1 ? "" : "s"} worked
                      </span>
                    )}
                  </Td>
                  <Td>
                    <span className="font-medium tabular-nums text-ink">{c.calls}</span>
                  </Td>
                  <Td>
                    <span className="font-medium tabular-nums text-ink">{c.connected}</span>
                    {c.answered_pct !== null && <span className="text-xs text-ink-muted"> ({c.answered_pct}%)</span>}
                  </Td>
                  <Td className="whitespace-nowrap tabular-nums">
                    {c.talk_real_seconds ? fromSeconds(c.talk_real_seconds) : <span className="text-ink-faint">-</span>}
                    {c.talk_logged_seconds > 0 && (
                      <span className="block text-xs text-ink-muted">+{fromSeconds(c.talk_logged_seconds)} typed</span>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap tabular-nums">
                    {c.first_call_at && single ? (
                      <>
                        {clockTime(c.first_call_at)} - {clockTime(c.last_call_at)}
                      </>
                    ) : c.last_call_at ? (
                      <>last {shortDate(c.last_call_at)}</>
                    ) : (
                      <span className="text-ink-faint">-</span>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap tabular-nums">
                    {c.calls ? minutes(c.active_minutes) : <span className="text-ink-faint">-</span>}
                    {c.idle_gaps > 0 && (
                      <span className="block text-xs text-warn">
                        {c.idle_gaps} break{c.idle_gaps === 1 ? "" : "s"} over 30m (longest {minutes(c.longest_gap_minutes)})
                      </span>
                    )}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {c.donors_reached}
                  </Td>
                  <Td align="right" className={`tabular-nums ${c.overdue_followups ? "font-medium text-danger" : ""}`}>
                    {c.overdue_followups}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {c.untouched_leads}
                  </Td>
                  <Td align="right" className="whitespace-nowrap tabular-nums">
                    {c.raised ? currency(c.raised) : <span className="text-ink-faint">-</span>}
                    {c.credits > 0 && (
                      <span className="block text-xs text-ink-muted">
                        {c.credits} credit{c.credits === 1 ? "" : "s"}
                        {c.raised_awaiting > 0 && ` · ${currency(c.raised_awaiting)} unchecked`}
                      </span>
                    )}
                  </Td>
                  <Td>
                    <Spark values={c.trend_7d} />
                  </Td>
                </tr>
              ))
            )}
          </Tbody>
        )}
      </TableShell>
      <div className="mt-6">
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold text-ink">
            Monthly donations by caller{" "}
            {monthly && (
              <span className="font-normal text-ink-muted">
                {currency(monthly.totals.raised)} in {number(monthly.totals.credits)} credits
              </span>
            )}
          </h2>
          <Input type="month" value={month} max={istToday().slice(0, 7)} onChange={(e) => setMonth(e.target.value)} className="w-44" />
        </div>
        {monthly && monthly.callers.length === 0 ? (
          <p className="text-sm text-ink-muted">No donations were credited to any caller in this month.</p>
        ) : (
          <TableShell>
            <Thead>
              <Th>Caller</Th>
              <Th align="right">Donations brought</Th>
              <Th align="right">Verified</Th>
              <Th align="right">Not checked yet</Th>
              <Th align="right">Credits</Th>
              <Th align="right">Days with a credit</Th>
            </Thead>
            {monthly ? (
              <Tbody>
                {monthly.callers.map((c) => (
                  <tr key={c.user_id}>
                    <Td className="font-medium text-ink">
                      {c.name}
                      {!c.active && <span className="ml-2 text-2xs text-ink-faint">inactive</span>}
                    </Td>
                    <Td align="right" className="font-semibold text-ink">{currency(c.raised)}</Td>
                    <Td align="right">{currency(c.verified)}</Td>
                    <Td align="right">{currency(c.awaiting)}</Td>
                    <Td align="right">{number(c.credits)}</Td>
                    <Td align="right">{number(c.days_with_credits)}</Td>
                  </tr>
                ))}
              </Tbody>
            ) : (
              <SkeletonRows cols={6} rows={3} />
            )}
          </TableShell>
        )}
      </div>
      {life && life.callers.length > 0 && (
        <div className="mt-6">
          <h2 className="mb-2 text-sm font-semibold text-ink">
            Total raised by each caller, all time{" "}
            <span className="font-normal text-ink-muted">
              {currency(life.totals.raised)} in {number(life.totals.credits)} credits
            </span>
          </h2>
          <TableShell>
            <Thead>
              <Th>Caller</Th>
              <Th align="right">Total raised</Th>
              <Th align="right">Verified</Th>
              <Th align="right">Not checked yet</Th>
              <Th align="right">Credits</Th>
              <Th>First - latest</Th>
            </Thead>
            <Tbody>
              {life.callers.map((c) => (
                <tr key={c.user_id}>
                  <Td className="font-medium text-ink">
                    {c.name}
                    {!c.active && <span className="ml-2 text-2xs text-ink-faint">inactive</span>}
                  </Td>
                  <Td align="right" className="font-semibold text-ink">{currency(c.raised)}</Td>
                  <Td align="right">{currency(c.verified)}</Td>
                  <Td align="right">{currency(c.awaiting)}</Td>
                  <Td align="right">{number(c.credits)}</Td>
                  <Td className="text-xs text-ink-muted">{shortDate(c.first_on)} - {shortDate(c.last_on)}</Td>
                </tr>
              ))}
            </Tbody>
          </TableShell>
        </div>
      )}
      <p className="mt-3 text-xs text-ink-muted">
        Active time counts the gap between a caller's calls up to 10 minutes each; a longer gap is a break, and the night
        between two days is never counted as one. Overdue and never-called are as of now, not the dates chosen. Raised is
        money credited to the caller in these dates, split into what has been checked against a statement and what is
        still on the caller's word. Click a caller to see every call and every rupee they raised.
      </p>

      {open && <CallerDay caller={open} from={from} to={to} onClose={() => setOpen(null)} />}
    </div>
  );
}

/* ----------------------------------------------------------- one caller's day */

function CallerDay({ caller, from, to, onClose }: { caller: Caller; from: string; to: string; onClose: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const single = from === to;

  useEffect(() => {
    const c = new AbortController();
    apiClient
      .get<Detail>(`/api/crm/team-activity/${caller.id}?from=${from}&to=${to}`, { signal: c.signal })
      .then(setD)
      .catch((e) => !isAbort(e) && setError((e as Error).message));
    return () => c.abort();
  }, [caller.id, from, to]);

  const maxHour = Math.max(1, ...(d?.hourly.map((h) => h.calls) ?? [1]));
  const maxDay = Math.max(1, ...(d?.days.map((x) => x.calls) ?? [1]));
  const maxRaised = Math.max(1, ...(d?.days.map((x) => x.raised) ?? [1]));
  const hours = Array.from({ length: 13 }, (_, i) => i + 8); // 8:00 - 20:00
  const when = (iso: string) => (single ? clockTime(iso) : `${shortDate(iso)} ${clockTime(iso)}`);

  return (
    <Modal title={`${caller.name} - ${single ? shortDate(from) : `${shortDate(from)} to ${shortDate(to)}`}`} onClose={onClose} wide>
      {error && (
        <div className="mb-3">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}
      <div className="mb-4 flex flex-wrap gap-2">
        <Badge tone="brand">{caller.calls} call{caller.calls === 1 ? "" : "s"}</Badge>
        <Badge tone="good">{caller.connected} answered</Badge>
        {caller.talk_real_seconds > 0 && <Badge tone="neutral">Talk {fromSeconds(caller.talk_real_seconds)}</Badge>}
        {caller.inbound_calls > 0 && <Badge tone="neutral">{caller.inbound_calls} from donors</Badge>}
        {caller.seva_wall_calls > 0 && <Badge tone="neutral">{caller.seva_wall_calls} Seva wall</Badge>}
        {caller.patron_calls > 0 && <Badge tone="neutral">{caller.patron_calls} Patron</Badge>}
        {caller.last_login_at && <Badge tone="neutral">Last login {shortDate(caller.last_login_at)} {clockTime(caller.last_login_at)}</Badge>}
      </div>

      {!d ? (
        <p className="text-sm text-ink-muted">Loading…</p>
      ) : (
        <>
          <div className="mb-5 grid gap-5 md:grid-cols-2">
            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.06em] text-ink-muted">Calls by hour</h3>
              <div className="flex h-24 items-end gap-1">
                {hours.map((h) => {
                  const row = d.hourly.find((x) => x.hour === h);
                  const n = row?.calls ?? 0;
                  return (
                    <div key={h} className="flex flex-1 flex-col items-center gap-1" title={`${h}:00 - ${n} call${n === 1 ? "" : "s"}, ${row?.connected ?? 0} answered`}>
                      <div className="flex h-16 w-full items-end">
                        <div className={`w-full rounded-t ${n ? "bg-brand-500" : "bg-sunken"}`} style={{ height: `${n ? Math.max(8, (n / maxHour) * 100) : 4}%` }} />
                      </div>
                      <span className="text-2xs text-ink-faint">{h}</span>
                    </div>
                  );
                })}
              </div>
            </div>
            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.06em] text-ink-muted">
                {single ? "Calls by day" : "Calls by day (bars) and money raised (line below)"}
              </h3>
              <div className="flex h-24 items-end gap-0.5">
                {d.days.map((x) => (
                  <div
                    key={x.date}
                    className="flex min-w-0 flex-1 flex-col items-center gap-1"
                    title={`${shortDate(x.date)}: ${x.calls} calls, ${x.connected} answered${x.raised ? `, ${currency(x.raised)} raised` : ""}`}
                  >
                    <div className="flex h-16 w-full items-end">
                      <div
                        className={`w-full rounded-t ${x.date === to ? "bg-brand-700" : "bg-brand-300"}`}
                        style={{ height: `${x.calls ? Math.max(8, (x.calls / maxDay) * 100) : 4}%`, opacity: x.calls ? 1 : 0.35 }}
                      />
                    </div>
                    <span className="text-2xs text-ink-faint">{d.days.length > 31 ? "" : Number(x.date.slice(8))}</span>
                  </div>
                ))}
              </div>
              {!single && (
                <div className="mt-1 flex h-6 items-end gap-0.5" aria-hidden>
                  {d.days.map((x) => (
                    <div key={x.date} className="flex min-w-0 flex-1 items-end">
                      <div className="w-full rounded-t bg-good" style={{ height: `${x.raised ? Math.max(12, (x.raised / maxRaised) * 100) : 0}%` }} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="mb-5 rounded-control bg-sunken p-3 ring-1 ring-line-soft">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-muted">Money raised</h3>
              <span className="text-lg font-semibold tabular-nums text-ink">{currency(d.money.raised)}</span>
            </div>
            {d.money.credits === 0 ? (
              <p className="text-sm text-ink-muted">Nothing was credited to {caller.name} in these dates.</p>
            ) : (
              <>
                <div className="mb-3 flex flex-wrap gap-2">
                  <Badge tone="good">{currency(d.money.verified)} verified</Badge>
                  {d.money.awaiting > 0 && <Badge tone="warn">{currency(d.money.awaiting)} not checked yet</Badge>}
                  <Badge tone="neutral">
                    {d.money.credits} credit{d.money.credits === 1 ? "" : "s"}
                  </Badge>
                  {d.money.by_kind.map((k) => (
                    <Badge key={k.kind} tone="brand">
                      {KIND_LABEL[k.kind] ?? k.kind}: {currency(k.raised)} ({k.n})
                    </Badge>
                  ))}
                </div>
                <div className="max-h-64 overflow-y-auto rounded-control bg-surface ring-1 ring-line-soft">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-sunken text-left text-2xs uppercase tracking-[0.06em] text-ink-muted">
                      <tr>
                        <th className="px-3 py-2">When</th>
                        <th className="px-3 py-2">Donor</th>
                        <th className="px-3 py-2">How</th>
                        <th className="px-3 py-2 text-right">Amount</th>
                        <th className="px-3 py-2">Checked</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line-soft">
                      {d.money.list.map((x) => (
                        <tr key={x.id}>
                          <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                            {shortDate(x.occurred_at)} {clockTime(x.occurred_at)}
                          </td>
                          <td className="px-3 py-2">
                            {x.donor_name || "-"}
                            {x.phone && <span className="block text-xs text-ink-muted">{x.phone}</span>}
                          </td>
                          <td className="px-3 py-2">
                            {KIND_LABEL[x.kind] ?? x.kind}
                            {x.note && <span className="block text-xs text-ink-muted">{x.note}</span>}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums">{currency(x.amount)}</td>
                          <td className="px-3 py-2">
                            {x.verified_at ? <Badge tone="good">Verified</Badge> : x.kind === "offline" ? <Badge tone="warn">Not yet</Badge> : <span className="text-xs text-ink-muted">Seen by DRM</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {d.money.list_capped && <p className="mt-1 text-xs text-ink-muted">Showing the latest 1,000 credits; the totals above cover all of them.</p>}
              </>
            )}
          </div>

          {d.outcomes.length > 0 && (
            <div className="mb-5 flex flex-wrap gap-2">
              {d.outcomes.map((o) => (
                <Badge key={o.outcome} tone="neutral">
                  {o.outcome}: {o.n}
                </Badge>
              ))}
            </div>
          )}

          {d.sessions.length > 0 && (
            <p className="mb-4 text-sm text-ink-muted">
              Calling runs:{" "}
              {d.sessions
                .map((s) => `${single ? "" : `${shortDate(s.started_at)} `}${clockTime(s.started_at)}${s.ended_at ? ` - ${clockTime(s.ended_at)}` : " (not finished)"} (${s.calls_logged} calls)`)
                .join(", ")}
            </p>
          )}

          <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.06em] text-ink-muted">Every call, newest first</h3>
          {d.timeline_capped && <p className="mb-2 text-xs text-ink-muted">Showing the latest 1,000 calls in these dates.</p>}
          {d.timeline.length === 0 ? (
            <p className="text-sm text-ink-muted">{single ? "No calls logged this day." : "No calls logged in these dates."}</p>
          ) : (
            <div className="max-h-96 overflow-y-auto rounded-control ring-1 ring-line-soft">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-sunken text-left text-2xs uppercase tracking-[0.06em] text-ink-muted">
                  <tr>
                    <th className="px-3 py-2">Time</th>
                    <th className="px-3 py-2">Donor</th>
                    <th className="px-3 py-2">Outcome</th>
                    <th className="px-3 py-2">Length</th>
                    <th className="px-3 py-2">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {d.timeline.map((x) => (
                    <tr key={x.id}>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{when(x.occurred_at)}</td>
                      <td className="px-3 py-2">
                        {x.donor_name || "-"}
                        {x.phone && <span className="block text-xs text-ink-muted">{x.phone}</span>}
                      </td>
                      <td className="px-3 py-2">
                        <Badge tone={x.connected ? "good" : "warn"}>{x.outcome ?? x.disposition ?? "-"}</Badge>
                        {x.direction === "inbound" && <span className="ml-1 text-xs text-ink-muted">incoming</span>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {x.duration_seconds ? fromSeconds(x.duration_seconds) : "-"}
                        <span className="block text-xs text-ink-muted">{x.source === "manual" ? "typed" : x.source === "recording" ? "added from recording" : "phone app"}</span>
                        {x.recording_url && (
                          <div className="mt-1">
                            <RecordingPlayer url={x.recording_url} seconds={x.duration_seconds ?? undefined} size="sm" />
                          </div>
                        )}
                      </td>
                      <td className="max-w-xs px-3 py-2 text-ink-soft">{x.note || ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
