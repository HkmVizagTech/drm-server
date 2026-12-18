"use client";

// Donor care: donors worth a personal call, biggest givers first (server: services/donorCare.ts).
//
//   Meta held back   donors a WhatsApp campaign could not reach (Meta limits marketing messages per person).
//   Stopped giving   regular donors - gave in two or more months - with nothing for 30 days.
//   Gave once        gave in one month only, 30 to 90 days ago: the second gift is the one that makes a donor.
//
// One flow for the caller: pick a list, open the first donor, and the call screen tells them who this is, why
// we are calling, what they gave and what to say. The result is the calling screen's own outcome panel - the
// same call results, callback dates, promises, "Donated now" amount, Send link and Send QR - and the call is
// logged exactly as everywhere else: a callback lands on Follow-ups on its day, a promise rings the reminder bell,
// and it counts in Team activity. After saving, the next donor opens by itself. "No answer" is one tap on the row.
// While someone is on a call, the others see "Being called by ..." on that donor.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { currency, currencyCompact, dateTime, istToday, number, relativeDate, shortDate } from "@/lib/format";
import { formatPhone } from "@/lib/calling";
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  EmptyState,
  Modal,
  PageHeader,
  Input,
  SearchInput,
  Select,
  Skeleton,
  TableShell,
  Tabs,
  Tbody,
  Td,
  Th,
  Thead,
} from "@/components/ui";
import { toast } from "@/components/toast";
import { downloadCsv } from "@/components/whatsapp/campaigns";
import { SourceCell, siteLabel } from "@/components/source";
import { OutcomePanel, useCallForm, type CallForm } from "@/components/calling/outcome-panel";
import { SendLink } from "@/components/send-link";
import { SendQr } from "@/components/send-qr";
import type { Disposition } from "@/lib/calling";

type List = "held" | "stopped" | "gave_once";
type Tab = "to_call" | "later" | "done";
type Outcome = "will_give" | "gave" | "no_answer" | "call_later" | "not_interested" | "wrong_number" | "spoke";

interface Row {
  person_id: string;
  name: string;
  phone: string;
  gifts: number;
  total: number;
  months: number;
  first_at: string;
  last_at: string;
  last_amount: number;
  last_purpose: string | null;
  last_site: string | null;
  last_page: string | null;
  monthly: boolean;
  held_at: string | null;
  gave_since: boolean;
  outcome: Outcome | null;
  note: string | null;
  follow_up_on: string | null;
  called_at: string | null;
  called_by_name: string | null;
  disposition: string | null;
  disposition_label: string | null;
  no_answers: number;
  tab: Tab;
  calling_by: string | null;
}

interface Counts { to_call: number; later: number; done: number; donors: number; given: number }
interface Source { site: string | null; page: string | null; donors: number }
interface ListData { counts: Record<Tab, number>; donors: number; given: number; rows: Row[]; total: number; run: string | null; sources: Source[] }
interface HeldRun { run: string; sent_at: string; held: number }

interface Brief {
  person: { id: string; name: string; phone: string; email: string | null };
  names: { name: string; is_primary: boolean; donation_count: number; donation_total: number }[];
  donations: { at: string; amount: number; purpose: string | null; given_name: string | null; sevak_name: string | null; type: string; site: string | null; page: string | null }[];
  calls: { at: string; list: string; context: string; outcome: Outcome; result: string | null; note: string | null; follow_up_on: string | null; by: string | null }[];
  lead: { status: string; status_label: string | null; owner: string | null; next_follow_up_at: string | null } | null;
}

const OUTCOMES: { key: Outcome; label: string; tone: "good" | "info" | "warn" | "danger" | "neutral"; hint: string }[] = [
  { key: "will_give", label: "Will give", tone: "good", hint: "Said they will give" },
  { key: "gave", label: "Gave", tone: "good", hint: "Gave during the call" },
  { key: "call_later", label: "Call later", tone: "info", hint: "Asked us to call another day" },
  { key: "no_answer", label: "No answer", tone: "warn", hint: "Did not pick up / busy" },
  { key: "not_interested", label: "Not interested", tone: "neutral", hint: "Does not want to give now" },
  { key: "wrong_number", label: "Wrong number", tone: "danger", hint: "Not this person's number" },
  { key: "spoke", label: "Spoke", tone: "neutral", hint: "Spoke to them" },
];
const outcomeOf = (k: Outcome | null) => OUTCOMES.find((o) => o.key === k);

const LISTS: { key: List; label: string; help: string }[] = [
  { key: "held", label: "Meta held back", help: "The WhatsApp campaign did not reach them - Meta limits marketing messages per person. Their number is fine." },
  { key: "stopped", label: "Stopped giving", help: "Gave in two or more months, and nothing for 30 days." },
  { key: "gave_once", label: "Gave once", help: "Gave in one month only, 30 to 90 days ago. A second gift makes a donor." },
];
const LIST_NAME: Record<string, string> = { held: "Meta held back", stopped: "Stopped giving", gave_once: "Gave once" };

const daysSince = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));
const monthYear = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
const forWhat = (p: string | null) => (p && p.trim() ? p.trim() : "seva");

/** The one line that says why this donor is on the list. */
function reason(list: List, r: Row, run: string | null): string {
  if (list === "held") {
    return `${run ? `“${run}”` : "The campaign"} did not reach them on WhatsApp. Last gave ${currency(r.last_amount)} for ${forWhat(r.last_purpose)}, ${relativeDate(r.last_at)}.`;
  }
  if (list === "stopped") {
    return `Gave ${r.gifts} times in ${r.months} months since ${monthYear(r.first_at)}. Nothing for ${daysSince(r.last_at)} days (last ${currency(r.last_amount)} for ${forWhat(r.last_purpose)}).`;
  }
  return `Gave ${currency(r.last_amount)} for ${forWhat(r.last_purpose)} on ${shortDate(r.last_at)}. No second gift yet.`;
}

/** What to say, in order. Plain lines the caller can read out. */
function script(list: List, r: Row, me: string, run: string | null): string[] {
  const hello = `Hare Krishna! Am I speaking with ${r.name}? This is ${me || "…"} from Hare Krishna Movement, Visakhapatnam.`;
  const thanks = `Thank you for your ${forWhat(r.last_purpose)} seva of ${currency(r.last_amount)} on ${shortDate(r.last_at)}.`;
  if (list === "held") {
    return [
      hello,
      thanks,
      `We sent you a message about ${run ?? "our programme"}, but WhatsApp did not deliver it - so I am calling to tell you myself.`,
      "Would you like to take part? I can send you the link on WhatsApp right now.",
    ];
  }
  if (list === "stopped") {
    return [
      hello,
      `Thank you for supporting the temple since ${monthYear(r.first_at)} - you have given ${r.gifts} times.`,
      "We have not heard from you for a while, and wanted to know how you are.",
      "Would you like to continue your seva this month? I can send the link on WhatsApp.",
    ];
  }
  return [
    hello,
    thanks,
    "How was your experience of giving? Did you receive your receipt?",
    "There is a seva coming up that you may like. Shall I send you the details on WhatsApp?",
  ];
}

export default function DonorCarePage() {
  const { user } = useAuth();
  const [list, setList] = useState<List>("held");
  const [tab, setTab] = useState<Tab>("to_call");
  const [runs, setRuns] = useState<HeldRun[] | null>(null);
  const [run, setRun] = useState("");
  const [summary, setSummary] = useState<Record<List, Counts> | null>(null);
  const [q, setQ] = useState("");
  // Where the donor's last gift came from: a site, and a page on it ("none" / "/" = not recorded).
  const [site, setSite] = useState("");
  const [page, setPage] = useState("");
  // What the donor has given in all, in rupees: typed freely, applied half a second after typing stops.
  const [minDraft, setMinDraft] = useState("");
  const [maxDraft, setMaxDraft] = useState("");
  const [min, setMin] = useState("");
  const [max, setMax] = useState("");
  useEffect(() => {
    const t = setTimeout(() => { setMin(minDraft.replace(/\D/g, "")); setMax(maxDraft.replace(/\D/g, "")); }, 500);
    return () => clearTimeout(t);
  }, [minDraft, maxDraft]);
  const [data, setData] = useState<ListData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  /** The call result being saved (its slug), so only that button spins. */
  const [saving, setSaving] = useState<string | null>(null);
  const [open, setOpen] = useState<Row | null>(null);
  const [exporting, setExporting] = useState(false);
  const [dispositions, setDispositions] = useState<Disposition[]>([]);
  const [retryAfterDays, setRetryAfterDays] = useState(1);
  const seq = useRef(0);

  // The calling screen's own call results: a donor care call is logged exactly like any other call.
  useEffect(() => {
    apiClient
      .get<{ dispositions: Disposition[]; settings?: Record<string, unknown> }>("/api/crm/config")
      .then((cfg) => {
        setDispositions(cfg.dispositions);
        const retry = Number(cfg.settings?.retry_after_days);
        if (Number.isFinite(retry) && retry >= 1) setRetryAfterDays(retry);
      })
      .catch(() => toast.error("Could not load the call results", "Refresh to try again."));
  }, []);

  useEffect(() => {
    apiClient
      .get<{ runs: HeldRun[] }>("/api/donor-care/runs")
      .then((r) => {
        setRuns(r.runs);
        setRun((cur) => cur || r.runs[0]?.run || "");
        if (!r.runs.length) setList((l) => (l === "held" ? "stopped" : l));
      })
      .catch(() => setRuns([]));
  }, []);

  const loadSummary = useCallback(() => {
    if (runs === null) return;
    const sp = new URLSearchParams();
    if (run) sp.set("run", run);
    if (site) sp.set("site", site);
    if (page) sp.set("page", page);
    if (min) sp.set("min", min);
    if (max) sp.set("max", max);
    apiClient
      .get<{ lists: Record<List, Counts> }>(`/api/donor-care/summary?${sp.toString()}`)
      .then((r) => setSummary(r.lists))
      .catch(() => undefined);
  }, [run, runs, site, page, min, max]);
  useEffect(() => { loadSummary(); }, [loadSummary]);

  const params = useCallback(
    (extra: Record<string, string> = {}) => {
      const sp = new URLSearchParams(extra);
      if (list === "held" && run) sp.set("run", run);
      if (site) sp.set("site", site);
      if (page) sp.set("page", page);
      if (min) sp.set("min", min);
      if (max) sp.set("max", max);
      return sp.toString();
    },
    [list, run, site, page, min, max]
  );

  const load = useCallback(() => {
    if (runs === null) return;
    const mine = ++seq.current;
    setLoading(true);
    apiClient
      .get<ListData>(`/api/donor-care/${list}?${params({ tab, q: q.trim() })}`)
      .then((r) => {
        if (mine !== seq.current) return;
        setData(r);
        setError("");
      })
      .catch((e) => { if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not load"); })
      .finally(() => { if (mine === seq.current) setLoading(false); });
  }, [list, tab, q, params, runs]);

  useEffect(() => {
    const h = setTimeout(load, q ? 300 : 0);
    return () => clearTimeout(h);
  }, [load, q]);

  const runName = list === "held" ? run || data?.run || null : null;

  const startCall = (r: Row) => {
    apiClient.post(`/api/donor-care/${list}/${r.person_id}/call-start`, {}).catch(() => undefined);
  };

  /** The next donor still to call after this one, skipping anyone another caller is on. */
  const nextAfter = (row: Row): Row | null => {
    const rows = data?.rows ?? [];
    const at = rows.findIndex((x) => x.person_id === row.person_id);
    return rows.slice(at + 1).find((x) => x.tab === "to_call" && !x.calling_by) ?? null;
  };

  /**
   * Save a call, logged exactly as the calling screen logs one. Then the next donor opens - except after
   * "Will pay by QR", where the QR still has to go.
   */
  const save = async (row: Row, d: Disposition, payload: Record<string, unknown> = {}, inbound = false, form?: CallForm) => {
    setSaving(d.slug);
    try {
      const res = await apiClient.post<{ auto_closed?: boolean; unanswered_streak?: number | null; follow_up_on?: string | null }>(
        `/api/donor-care/${list}/${row.person_id}/call`,
        { ...payload, disposition: d.slug, direction: inbound ? "inbound" : undefined, run: list === "held" ? runName : undefined }
      );
      toast.success(`Saved: ${d.label}`, res.follow_up_on ? `${row.name} · on Follow-ups ${shortDate(res.follow_up_on)}` : row.name);
      if (res.auto_closed) {
        toast.info("Closed: Not reachable", `${res.unanswered_streak ?? ""} unanswered attempts in a row. Reopen it from Leads if needed.`);
      }
      form?.reset();
      if (d.slug === "will_pay_qr") toast.info("Now send the QR", "It is on the right.");
      else if (open?.person_id === row.person_id) setOpen(nextAfter(row));
      load();
      loadSummary();
    } catch (e) {
      toast.error("Could not save the call", e instanceof Error ? e.message : undefined);
    } finally {
      setSaving(null);
    }
  };

  const noAnswer = dispositions.find((d) => d.slug === "no_answer") ?? null;

  const exportCsv = async () => {
    setExporting(true);
    try {
      const label = list === "held" ? `Meta held back - ${runName ?? "campaign"}` : LIST_NAME[list];
      await downloadCsv(`/api/donor-care/${list}/export.csv?${params()}`, `Donor care - ${label} - ${istToday()}.csv`);
    } catch (e) {
      toast.error("Download failed", e instanceof Error ? e.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  const pick = (l: List) => {
    if (l === list) return;
    setList(l);
    setTab("to_call");
    setQ("");
    setSite("");
    setPage("");
    setMinDraft("");
    setMaxDraft("");
    setData(null);
  };

  const firstToCall = data?.rows.find((r) => r.tab === "to_call" && !r.calling_by) ?? null;

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="Donors"
        title="Donor care"
        actions={
          <Link href="/donor-care/results" className={buttonClass("secondary", "md")}>
            Results
          </Link>
        }
      />

      {/* The three lists, as cards: how many are left to call in each. */}
      <div className="grid gap-3 md:grid-cols-3">
        {LISTS.map((l) => {
          const c = summary?.[l.key];
          const active = list === l.key;
          const off = l.key === "held" && runs !== null && runs.length === 0;
          return (
            <button
              key={l.key}
              type="button"
              disabled={off}
              onClick={() => pick(l.key)}
              className={`rounded-2xl border p-4 text-left transition-colors disabled:opacity-50 ${
                active ? "border-brand-600 bg-brand-50 shadow-flat" : "border-line-soft bg-surface hover:bg-sunken"
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <p className="font-semibold text-ink">{l.label}</p>
                {c ? (
                  <p className="text-sm text-ink-muted">
                    <span className="text-xl font-bold tabular-nums text-ink">{number(c.to_call)}</span> to call
                  </p>
                ) : (
                  !off && <Skeleton className="h-6 w-16" />
                )}
              </div>
              <p className="mt-1 text-xs text-ink-muted">{off ? "No campaign has been held back yet." : l.help}</p>
              {c && c.donors > 0 && (
                <p className="mt-2 text-xs text-ink-soft">
                  {number(c.donors)} donors · gave {currencyCompact(c.given)} · {number(c.done)} done
                </p>
              )}
            </button>
          );
        })}
      </div>

      {list === "held" && runs && runs.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-ink-muted">Campaign</span>
          <div className="w-full max-w-md">
            <Select
              value={run}
              onChange={(v) => { setRun(v); setTab("to_call"); setData(null); }}
              ariaLabel="Campaign"
              options={runs.map((r) => ({ value: r.run, label: `${r.run} · ${number(r.held)} held back` }))}
            />
          </div>
        </div>
      )}

      {error && <Alert tone="danger">{error}</Alert>}

      <Card>
        <div className="mb-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Tabs
              variant="pill"
              items={[
                { key: "to_call", label: "To call", count: data?.counts.to_call },
                { key: "later", label: "Call later", count: data?.counts.later },
                { key: "done", label: "Done", count: data?.counts.done },
              ]}
              value={tab}
              onChange={(k) => setTab(k as Tab)}
            />
            {tab === "to_call" && firstToCall && (
              <Button icon="phoneOutgoing" onClick={() => setOpen(firstToCall)}>
                Start calling
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput value={q} onChange={setQ} placeholder="Search name or number" className="w-full sm:w-72" />
            <SourceFilter
              sources={data?.sources ?? []}
              site={site}
              page={page}
              onChange={(s, p) => { setSite(s); setPage(p); }}
            />
            <div className="flex items-center gap-1.5">
              <Input inputMode="numeric" value={minDraft} onChange={(e) => setMinDraft(e.target.value)} placeholder="Given from Rs" aria-label="Given at least, in rupees" className="w-36" />
              <span className="text-ink-muted">to</span>
              <Input inputMode="numeric" value={maxDraft} onChange={(e) => setMaxDraft(e.target.value)} placeholder="up to Rs" aria-label="Given at most, in rupees" className="w-32" />
            </div>
            <span className="flex-1" />
            <Button variant="secondary" icon="download" loading={exporting} disabled={!data?.donors} onClick={exportCsv}>
              Download all
            </Button>
          </div>
        </div>

        {!data ? (
          <Skeleton className="h-48" />
        ) : data.rows.length === 0 ? (
          <EmptyState
            icon="users"
            title={q || site || page || min || max ? "No one matches" : tab === "to_call" ? "Everyone here has been called" : "No one here"}
            message={q || site || page || min || max ? "Try another name, number, source or amount." : tab === "later" ? "Call-backs you set appear here until their day." : tab === "done" ? "Donors you finish with appear here." : ""}
          />
        ) : (
          <div className={loading ? "opacity-60 transition-opacity" : "transition-opacity"}>
            {data.total > data.rows.length && (
              <p className="mb-2 text-xs text-ink-muted">
                The {number(data.rows.length)} biggest givers of {number(data.total)}. Search, or download the list for everyone.
              </p>
            )}
            <TableShell>
              <Thead>
                <Th>Donor</Th>
                <Th>Why call</Th>
                <Th align="right">Given</Th>
                <Th>Last gift from</Th>
                <Th>Last call</Th>
                <Th align="right">{""}</Th>
              </Thead>
              <Tbody>
                {data.rows.map((r) => (
                  <tr key={r.person_id} className="cursor-pointer" onClick={() => setOpen(r)}>
                    <Td>
                      <span className="font-medium text-ink">{r.name}</span>
                      <span className="block text-xs tabular-nums text-ink-muted">{formatPhone(r.phone)}</span>
                      <span className="mt-1 flex flex-wrap gap-1">
                        {r.calling_by && <Badge tone="warn">Being called by {r.calling_by}</Badge>}
                        {r.monthly && <Badge tone="brand">Monthly donor</Badge>}
                        {r.gave_since && <Badge tone="good">Gave since the campaign</Badge>}
                      </span>
                    </Td>
                    <Td className="max-w-sm text-sm text-ink-soft">{reason(list, r, runName)}</Td>
                    <Td align="right">
                      <span className="font-semibold tabular-nums text-ink">{currency(r.total)}</span>
                      <span className="block text-xs text-ink-muted">{number(r.gifts)} gift{r.gifts === 1 ? "" : "s"}</span>
                    </Td>
                    <Td>
                      <SourceCell site={r.last_site} page={r.last_page} />
                    </Td>
                    <Td>
                      <LastCall r={r} />
                    </Td>
                    <Td align="right" className="whitespace-nowrap">
                      <div className="flex items-center justify-end gap-2" onClick={(e) => e.stopPropagation()}>
                        <a href={telOf(r.phone)} onClick={() => startCall(r)} className={buttonClass("primary", "sm")} title={`Call ${r.name}`}>
                          Call
                        </a>
                        {noAnswer && (
                          <Button size="sm" variant="secondary" disabled={!!saving} onClick={() => void save(r, noAnswer)}>
                            No answer
                          </Button>
                        )}
                        <Button size="sm" variant="secondary" onClick={() => setOpen(r)}>
                          Open
                        </Button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </Tbody>
            </TableShell>
          </div>
        )}
      </Card>

      {open && (
        <CallScreen
          key={open.person_id}
          list={list}
          row={open}
          run={runName}
          me={user?.name ?? ""}
          dispositions={dispositions}
          retryAfterDays={retryAfterDays}
          saving={saving}
          onCall={() => startCall(open)}
          onClose={() => setOpen(null)}
          onNext={nextAfter(open) ? () => setOpen(nextAfter(open)) : null}
          onSave={(d, payload, inbound, form) => void save(open, d, payload, inbound, form)}
        />
      )}
    </div>
  );
}

const telOf = (phone: string) => `tel:+91${phone.replace(/\D/g, "").slice(-10)}`;

function LastCall({ r }: { r: Row }) {
  if (!r.outcome) return <span className="text-ink-faint">Not called</span>;
  return (
    <>
      <Badge tone={outcomeOf(r.outcome)?.tone ?? "neutral"}>
        {r.disposition_label ?? outcomeOf(r.outcome)?.label}
        {r.outcome === "no_answer" && r.no_answers > 1 ? ` ×${r.no_answers}` : ""}
      </Badge>
      {r.follow_up_on && <span className="ml-1 text-xs text-ink-muted">Follow-up {shortDate(r.follow_up_on)}</span>}
      {r.note && <span className="mt-0.5 block max-w-xs text-xs text-ink-soft">{r.note}</span>}
      <span className="block text-xs text-ink-faint">
        {r.called_by_name ? `${r.called_by_name} · ` : ""}
        {r.called_at ? dateTime(r.called_at) : ""}
      </span>
    </>
  );
}

/** One donor, everything needed for the call, and the result - with the calling screen's own outcome panel. */
function CallScreen({
  list,
  row,
  run,
  me,
  dispositions,
  retryAfterDays,
  saving,
  onCall,
  onClose,
  onNext,
  onSave,
}: {
  list: List;
  row: Row;
  run: string | null;
  me: string;
  dispositions: Disposition[];
  retryAfterDays: number;
  saving: string | null;
  onCall: () => void;
  onClose: () => void;
  onNext: (() => void) | null;
  onSave: (d: Disposition, payload: Record<string, unknown>, inbound: boolean, form: CallForm) => void;
}) {
  const [brief, setBrief] = useState<Brief | null>(null);
  const [briefError, setBriefError] = useState("");
  const [leadId, setLeadId] = useState<string | null>(null);
  const [inbound, setInbound] = useState(false);
  const form = useCallForm();
  const noteRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    apiClient
      .get<Brief>(`/api/donor-care/${list}/${row.person_id}/brief`)
      .then(setBrief)
      .catch((e) => setBriefError(e instanceof Error ? e.message : "Could not load the donor"));
    // The donor's lead, for Send link / Send QR (made, closed, if they have none).
    apiClient
      .post<{ lead_id: string }>(`/api/donor-care/${list}/${row.person_id}/lead`, {})
      .then((r) => setLeadId(r.lead_id))
      .catch(() => setLeadId(null));
  }, [list, row.person_id]);

  const lines = useMemo(() => script(list, row, me, run), [list, row, me, run]);
  const others = (brief?.names ?? []).filter((n) => !n.is_primary);

  const pick = (d: Disposition) => {
    if (saving) return;
    // As on the calling screen: "Will donate later" needs a day, a promise or a note.
    if (d.slug === "will_donate" && !form.followUp && !form.customDate && !form.remWhen && !form.note.trim()) {
      toast.warn("Pick when they will donate, or write a note.");
      return;
    }
    onSave(d, form.payload(), inbound, form);
  };

  return (
    <Modal
      title={row.name}
      onClose={onClose}
      wide
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={!!saving}>Close</Button>
          {onNext && (
            <Button variant="secondary" iconRight="arrowRight" onClick={onNext} disabled={!!saving}>
              Skip to next donor
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {/* Who, and the call button */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-lg tabular-nums text-ink">{formatPhone(row.phone)}</p>
            <div className="mt-1 flex flex-wrap gap-1">
              <Badge tone="neutral">{LIST_NAME[list]}</Badge>
              {row.monthly && <Badge tone="brand">Monthly donor</Badge>}
              {row.gave_since && <Badge tone="good">Gave since the campaign</Badge>}
              {row.no_answers > 0 && <Badge tone="warn">No answer ×{row.no_answers}</Badge>}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Link href={`/people/${row.person_id}`} target="_blank" className="text-sm font-medium text-brand-700 hover:underline">
              Full profile
            </Link>
            <a href={telOf(row.phone)} onClick={onCall} className={buttonClass("primary", "lg")}>
              Call {row.name.split(" ")[0]}
            </a>
          </div>
        </div>

        {row.calling_by && <Alert tone="warn">{row.calling_by} tapped Call on this donor a few minutes ago. Check with them before calling.</Alert>}
        {brief?.lead?.owner && brief.lead.owner !== me && (
          <Alert tone="info">
            {brief.lead.owner} also follows this donor in Calling ({brief.lead.status_label ?? brief.lead.status}
            {brief.lead.next_follow_up_at ? `, follow-up ${shortDate(brief.lead.next_follow_up_at)}` : ""}).
          </Alert>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-4">
            <section>
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">Why we are calling</p>
              <p className="mt-1 text-sm text-ink">{reason(list, row, run)}</p>
              <p className="mt-1 text-sm text-ink-soft">
                Given in all: <span className="font-semibold text-ink">{currency(row.total)}</span> in {number(row.gifts)} gift{row.gifts === 1 ? "" : "s"} since{" "}
                {shortDate(row.first_at)}.
              </p>
              {others.length > 0 && (
                <p className="mt-1 text-sm text-ink-soft">
                  This number also gives as <span className="font-medium text-ink">{others.map((n) => n.name).join(", ")}</span> - ask who you are speaking to.
                </p>
              )}
            </section>

            <section className="rounded-xl border border-line-soft bg-sunken p-3">
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">What to say</p>
              <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-sm text-ink">
                {lines.map((l) => <li key={l}>{l}</li>)}
              </ol>
            </section>

            <section>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-muted">How did it go?</p>
              {dispositions.length === 0 ? (
                <Skeleton className="h-40" />
              ) : (
                <OutcomePanel
                  retryAfterDays={retryAfterDays}
                  form={form}
                  dispositions={dispositions}
                  keys={NO_KEYS}
                  saving={saving}
                  onPick={pick}
                  askFirst={false}
                  selected={null}
                  inbound={inbound}
                  onInboundChange={setInbound}
                  shortcutsOn={false}
                  onShortcutsChange={() => undefined}
                  showKeys={false}
                  noteRef={noteRef}
                  logged={null}
                />
              )}
            </section>
          </div>

          <div className="space-y-4">
            {briefError && <Alert tone="danger">{briefError}</Alert>}
            {leadId && (
              <section className="rounded-xl border border-line-soft p-3">
                <SendLink leadId={leadId} leadName={row.name} compact onSent={() => toast.success("WhatsApp opened", "Press send there.")} />
                <div className="mt-3 border-t border-line-soft pt-3">
                  <SendQr leadId={leadId} leadName={row.name} onShared={() => toast.success("QR shared", "Press send in WhatsApp.")} />
                </div>
              </section>
            )}
            <section>
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">Their gifts</p>
              {!brief ? (
                <Skeleton className="mt-2 h-28" />
              ) : (
                <ul className="mt-2 divide-y divide-line-soft rounded-xl border border-line-soft">
                  {brief.donations.map((d, i) => (
                    <li key={`${d.at}-${i}`} className="flex items-baseline justify-between gap-3 px-3 py-2 text-sm">
                      <span className="min-w-0">
                        <span className="text-ink">{forWhat(d.purpose)}</span>
                        <span className="block text-xs text-ink-muted">
                          {shortDate(d.at)}
                          {d.given_name ? ` · as ${d.given_name}` : ""}
                          {d.sevak_name ? ` · for ${d.sevak_name}` : ""}
                          {d.type === "recurring" ? " · monthly" : ""}
                          {d.site ? ` · ${siteLabel(d.site)}${d.page ? ` ${d.page}` : ""}` : ""}
                        </span>
                      </span>
                      <span className="tabular-nums font-medium text-ink">{currency(d.amount)}</span>
                    </li>
                  ))}
                  {brief.donations.length === 0 && <li className="px-3 py-2 text-sm text-ink-muted">No gifts found.</li>}
                </ul>
              )}
            </section>

            {brief && brief.calls.length > 0 && (
              <section>
                <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">Earlier donor care calls</p>
                <ul className="mt-2 space-y-1.5">
                  {brief.calls.map((c, i) => (
                    <li key={`${c.at}-${i}`} className="text-sm">
                      <Badge tone={outcomeOf(c.outcome)?.tone ?? "neutral"}>{c.result ?? outcomeOf(c.outcome)?.label ?? c.outcome}</Badge>
                      <span className="ml-1.5 text-xs text-ink-muted">
                        {dateTime(c.at)}{c.by ? ` · ${c.by}` : ""} · {LIST_NAME[c.list] ?? c.list}
                        {c.follow_up_on ? ` · back on ${shortDate(c.follow_up_on)}` : ""}
                      </span>
                      {c.note && <span className="block text-xs text-ink-soft">{c.note}</span>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

const NO_KEYS = new Map<string, number>();

/** Site and page of the donor's last gift, with how many donors each holds in this list. */
function SourceFilter({
  sources,
  site,
  page,
  onChange,
}: {
  sources: Source[];
  site: string;
  page: string;
  onChange: (site: string, page: string) => void;
}) {
  const siteKey = (s: string | null) => s ?? "none";
  const pageKey = (p: string | null) => p ?? "/";
  const sites = new Map<string, number>();
  for (const s of sources) sites.set(siteKey(s.site), (sites.get(siteKey(s.site)) ?? 0) + s.donors);
  const pages = new Map<string, number>();
  for (const s of sources) {
    if (site && siteKey(s.site) !== site) continue;
    pages.set(pageKey(s.page), (pages.get(pageKey(s.page)) ?? 0) + s.donors);
  }
  if (sources.length === 0 && !site && !page) return null;
  return (
    <>
      <div className="w-full sm:w-48">
        <Select
          value={site}
          onChange={(v) => onChange(v, "")}
          ariaLabel="Site"
          options={[
            { value: "", label: "All sites" },
            ...[...sites.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ value: k, label: `${k === "none" ? "Site not recorded" : siteLabel(k)} (${number(n)})` })),
          ]}
        />
      </div>
      <div className="w-full sm:w-60">
        <Select
          value={page}
          onChange={(v) => onChange(site, v)}
          ariaLabel="Page"
          options={[
            { value: "", label: "All pages" },
            ...[...pages.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ value: k, label: `${k === "/" ? "No page" : k} (${number(n)})` })),
          ]}
        />
      </div>
    </>
  );
}
