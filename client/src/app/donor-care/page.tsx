"use client";

// Donor care: donors worth a personal call, biggest givers first (server: services/donorCare.ts).
//
//   Meta held back   donors a WhatsApp campaign could not reach (Meta limits marketing messages per person).
//   Stopped giving   regular donors - gave in two or more months - with nothing for 30 days.
//   Gave once        gave in one month only, 30 to 90 days ago: the second gift is the one that makes a donor.
//
// One flow for the caller: pick a list, open the first donor, and the call screen tells them who this is, why
// we are calling, what they gave and what to say. Call, choose how it went, "Save and next" - the next donor opens.
// "No answer" is one tap. While someone is on a call, the others see "Being called by ..." on that donor.
// A saved call goes into the ordinary call log, so it counts in Team activity; it changes nothing else.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { currency, currencyCompact, dateTime, istDayPlus, istToday, number, relativeDate, shortDate } from "@/lib/format";
import { formatPhone } from "@/lib/calling";
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  SearchInput,
  Select,
  Skeleton,
  TableShell,
  Tabs,
  Tbody,
  Td,
  Textarea,
  Th,
  Thead,
} from "@/components/ui";
import { toast } from "@/components/toast";
import { downloadCsv } from "@/components/whatsapp/campaigns";

type List = "held" | "stopped" | "gave_once";
type Tab = "to_call" | "later" | "done";
type Outcome = "will_give" | "gave" | "no_answer" | "call_later" | "not_interested" | "wrong_number";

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
  monthly: boolean;
  held_at: string | null;
  gave_since: boolean;
  outcome: Outcome | null;
  note: string | null;
  follow_up_on: string | null;
  called_at: string | null;
  called_by_name: string | null;
  no_answers: number;
  tab: Tab;
  calling_by: string | null;
}

interface Counts { to_call: number; later: number; done: number; donors: number; given: number }
interface ListData { counts: Record<Tab, number>; donors: number; given: number; rows: Row[]; total: number; run: string | null }
interface HeldRun { run: string; sent_at: string; held: number }

interface Brief {
  person: { id: string; name: string; phone: string; email: string | null };
  names: { name: string; is_primary: boolean; donation_count: number; donation_total: number }[];
  donations: { at: string; amount: number; purpose: string | null; given_name: string | null; sevak_name: string | null; type: string }[];
  calls: { at: string; list: string; context: string; outcome: Outcome; note: string | null; follow_up_on: string | null; by: string | null }[];
  lead: { status: string; status_label: string | null; owner: string | null; next_follow_up_at: string | null } | null;
}

const OUTCOMES: { key: Outcome; label: string; tone: "good" | "info" | "warn" | "danger" | "neutral"; hint: string }[] = [
  { key: "will_give", label: "Will give", tone: "good", hint: "Said they will give" },
  { key: "gave", label: "Gave", tone: "good", hint: "Gave during the call" },
  { key: "call_later", label: "Call later", tone: "info", hint: "Asked us to call another day" },
  { key: "no_answer", label: "No answer", tone: "warn", hint: "Did not pick up / busy" },
  { key: "not_interested", label: "Not interested", tone: "neutral", hint: "Does not want to give now" },
  { key: "wrong_number", label: "Wrong number", tone: "danger", hint: "Not this person's number" },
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
  const [data, setData] = useState<ListData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const [open, setOpen] = useState<Row | null>(null);
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);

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
    apiClient
      .get<{ lists: Record<List, Counts> }>(`/api/donor-care/summary${run ? `?run=${encodeURIComponent(run)}` : ""}`)
      .then((r) => setSummary(r.lists))
      .catch(() => undefined);
  }, [run, runs]);
  useEffect(() => { loadSummary(); }, [loadSummary]);

  const params = useCallback(
    (extra: Record<string, string> = {}) => {
      const sp = new URLSearchParams(extra);
      if (list === "held" && run) sp.set("run", run);
      return sp.toString();
    },
    [list, run]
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

  /** Save a call; with `next`, open the next donor still to call. */
  const save = async (row: Row, outcome: Outcome, note?: string, followUp?: string, next = false) => {
    setSaving(row.person_id);
    try {
      await apiClient.post(`/api/donor-care/${list}/${row.person_id}/call`, {
        outcome,
        note: note || undefined,
        follow_up_on: followUp || undefined,
        run: list === "held" ? runName : undefined,
      });
      toast.success(`${row.name}: ${outcomeOf(outcome)?.label ?? "saved"}`);
      const rows = data?.rows ?? [];
      const at = rows.findIndex((x) => x.person_id === row.person_id);
      const following = next ? rows.slice(at + 1).find((x) => x.tab === "to_call" && !x.calling_by) ?? null : null;
      setOpen(following);
      load();
      loadSummary();
    } catch (e) {
      toast.error("Could not save the call", e instanceof Error ? e.message : undefined);
    } finally {
      setSaving(null);
    }
  };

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
    setData(null);
  };

  const firstToCall = data?.rows.find((r) => r.tab === "to_call" && !r.calling_by) ?? null;

  return (
    <div className="space-y-4">
      <PageHeader eyebrow="Donors" title="Donor care" />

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
            title={q ? "No one matches" : tab === "to_call" ? "Everyone here has been called" : "No one here"}
            message={q ? "Try another name or number." : tab === "later" ? "Call-backs you set appear here until their day." : tab === "done" ? "Donors you finish with appear here." : ""}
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
                      <LastCall r={r} />
                    </Td>
                    <Td align="right" className="whitespace-nowrap">
                      <div className="flex items-center justify-end gap-2" onClick={(e) => e.stopPropagation()}>
                        <a href={telOf(r.phone)} onClick={() => startCall(r)} className={buttonClass("primary", "sm")} title={`Call ${r.name}`}>
                          Call
                        </a>
                        <Button size="sm" variant="secondary" loading={saving === r.person_id} onClick={() => void save(r, "no_answer")}>
                          No answer
                        </Button>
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
          saving={saving === open.person_id}
          onCall={() => startCall(open)}
          onClose={() => setOpen(null)}
          onSave={(o, n, f, next) => void save(open, o, n, f, next)}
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
        {outcomeOf(r.outcome)?.label}
        {r.outcome === "no_answer" && r.no_answers > 1 ? ` ×${r.no_answers}` : ""}
      </Badge>
      {r.outcome === "call_later" && r.follow_up_on && <span className="ml-1 text-xs text-ink-muted">on {shortDate(r.follow_up_on)}</span>}
      {r.note && <span className="mt-0.5 block max-w-xs text-xs text-ink-soft">{r.note}</span>}
      <span className="block text-xs text-ink-faint">
        {r.called_by_name ? `${r.called_by_name} · ` : ""}
        {r.called_at ? dateTime(r.called_at) : ""}
      </span>
    </>
  );
}

/** One donor, everything needed for the call, and the result. */
function CallScreen({
  list,
  row,
  run,
  me,
  saving,
  onCall,
  onClose,
  onSave,
}: {
  list: List;
  row: Row;
  run: string | null;
  me: string;
  saving: boolean;
  onCall: () => void;
  onClose: () => void;
  onSave: (outcome: Outcome, note: string, followUp: string, next: boolean) => void;
}) {
  const [brief, setBrief] = useState<Brief | null>(null);
  const [briefError, setBriefError] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [note, setNote] = useState("");
  const [day, setDay] = useState(istDayPlus(1));

  useEffect(() => {
    apiClient
      .get<Brief>(`/api/donor-care/${list}/${row.person_id}/brief`)
      .then(setBrief)
      .catch((e) => setBriefError(e instanceof Error ? e.message : "Could not load the donor"));
  }, [list, row.person_id]);

  const lines = useMemo(() => script(list, row, me, run), [list, row, me, run]);
  const others = (brief?.names ?? []).filter((n) => !n.is_primary);
  const ready = !!outcome && (outcome !== "call_later" || day >= istToday());
  const submit = (next: boolean) => outcome && onSave(outcome, note.trim(), outcome === "call_later" ? day : "", next);

  return (
    <Modal
      title={row.name}
      onClose={onClose}
      wide
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Close</Button>
          <Button variant="secondary" loading={saving} disabled={!ready} onClick={() => submit(false)}>Save</Button>
          <Button loading={saving} disabled={!ready} onClick={() => submit(true)}>Save and next</Button>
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
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">How did it go?</p>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                {OUTCOMES.map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    title={o.hint}
                    onClick={() => setOutcome(o.key)}
                    className={`rounded-xl border px-3 py-2.5 text-sm font-medium transition-colors ${
                      outcome === o.key ? "border-brand-600 bg-brand-50 text-brand-800" : "border-line bg-surface text-ink hover:bg-sunken"
                    }`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
              {outcome === "call_later" && (
                <div className="mt-3">
                  <Field label="Call back on">
                    <Input type="date" value={day} min={istToday()} onChange={(e) => setDay(e.target.value)} className="max-w-xs" />
                  </Field>
                </div>
              )}
              <div className="mt-3">
                <Field label="Note" hint="What they said: the amount, the seva, the best time to call.">
                  <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} />
                </Field>
              </div>
            </section>
          </div>

          <div className="space-y-4">
            {briefError && <Alert tone="danger">{briefError}</Alert>}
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
                      <Badge tone={outcomeOf(c.outcome)?.tone ?? "neutral"}>{outcomeOf(c.outcome)?.label ?? c.outcome}</Badge>
                      <span className="ml-1.5 text-xs text-ink-muted">
                        {dateTime(c.at)}{c.by ? ` · ${c.by}` : ""} · {LIST_NAME[c.list] ?? c.list}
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
