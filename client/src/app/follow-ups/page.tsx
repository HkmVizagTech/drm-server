"use client";

// Follow-ups - the promises the temple has made.
//
// Every row here is somebody who was told they would be rung back. That is why
// overdue comes first and is the loudest thing on the screen: a missed callback
// is not an admin tidiness problem, it is a donor who was told something that
// turned out not to be true.
//
// Three buckets, in the order they matter: overdue, today, then the week ahead.
// Each row can be acted on without leaving the page - ring it, push it, or drop
// it - because a board that forces a detour to the lead screen for every line
// stops being worked after the first twenty.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSessionState } from "@/lib/session-state";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiClient } from "@/lib/api";
import { callHref, runHref, startRun } from "@/lib/calling";
import { toast } from "@/components/toast";
import { useAuth } from "@/lib/auth-context";
import { currency, dueLabel, istDayPlus, istInputToISO, istInstant, number, shortDate } from "@/lib/format";
import {
  Alert,
  AlertPicker,
  Avatar,
  Badge,
  Button,
  Card,
  DropdownMenu,
  EmptyState,
  Field,
  Icon,
  Input,
  Modal,
  PageHeader,
  SearchInput,
  SegmentedControl,
  Select,
  Skeleton,
  Textarea,
  Toolbar,
  buttonClass,
} from "@/components/ui";
import { ALERT_OPTIONS, DEFAULT_ALERTS } from "@/lib/reminders";

interface Lead {
  id: string;
  phone: string;
  name: string | null;
  city: string | null;
  status_label: string | null;
  next_follow_up_at: string | null;
  follow_up_note: string | null;
  remarks: string | null;
  call_attempts: number;
  expected_amount: string | null;
  assigned_to_name: string | null;
  total_donated: string | null;
  donation_count: number | null;
}

interface Bucket {
  key: string;
  title: string;
  caption: string;
  query: string;
  tone: "danger" | "warn" | "neutral";
}

const BUCKETS: Bucket[] = [
  {
    key: "overdue",
    title: "Overdue",
    caption: "Should have been called",
    query: "due=overdue",
    tone: "danger",
  },
  {
    key: "today",
    title: "Due today",
    caption: "Call today",
    query: "due=today_only",
    tone: "warn",
  },
  {
    key: "upcoming",
    title: "Coming up",
    caption: "Later",
    query: "due=upcoming",
    tone: "neutral",
  },
];

// 10am on the n-th day from now at the temple, counted off the IST calendar so
// that the day a caller picks is the day the office will see.
function inDays(n: number): string {
  return istInstant(istDayPlus(n), "10:00").toISOString();
}

interface Batch {
  id: string;
  filename: string;
  sheet_name: string | null;
  label: string | null;
  leads_added: number;
}
interface Config {
  users: { id: string; name: string; role: string }[];
  batches: Batch[];
  preachers: { id: string; code: string; name: string | null }[];
}

/** What the office calls a sheet: its own label, else the tab, else the file. */
function batchName(b: Batch): string {
  const base = b.label || b.filename.replace(/\.(xlsx|xls|csv)$/i, "");
  return b.sheet_name && b.sheet_name !== base ? `${base} · ${b.sheet_name}` : base;
}


export default function FollowUpsPage() {
  const [data, setData] = useState<Record<string, Lead[]>>({});
  const [loading, setLoading] = useState(true);
  const [mineOnly, setMineOnly] = useSessionState("followups:mineOnly", false);
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [adding, setAdding] = useState(false);

  // The narrowing. Empty string means "everything", so one Select can offer an
  // "all" row without a separate flag per filter.
  const [batch, setBatch] = useSessionState("followups:batch", "");
  const [preacher, setPreacher] = useSessionState("followups:preacher", "");
  const [who, setWho] = useSessionState("followups:who", "");
  const [search, setSearch] = useSessionState("followups:search", "");

  // Who is signed in, so "just mine" can filter without asking. Comes from the
  // auth context rather than localStorage: the context is the one place that
  // knows whether the session is still valid.
  const { user } = useAuth();
  const me = user?.id ?? null;

  // "Just mine" and the assignee dropdown are the same filter, so they are
  // resolved here once rather than fighting each other in the query string.
  const assignee = mineOnly && me ? me : who;

  const extra = useMemo(() => {
    const p = new URLSearchParams();
    if (assignee) p.set("assigned_to", assignee);
    if (batch) p.set("batch", batch);
    if (preacher) p.set("preacher", preacher);
    if (search.trim()) p.set("search", search.trim());
    const s = p.toString();
    return s ? `&${s}` : "";
  }, [assignee, batch, preacher, search]);

  const fetchBuckets = useCallback(async () => {
    const results = await Promise.all(
      BUCKETS.map((b) =>
        // followups=true: what the temple counts as a follow-up, which leaves out
        // the system's own retry after an unanswered call for anyone who is not a
        // Nearly gave lead. See FOLLOW_UP_LISTED on the server.
        apiClient.get<{ leads: Lead[] }>(`/api/crm/leads?${b.query}&followups=true&sort=due&limit=100${extra}`)
      )
    );
    return Object.fromEntries(BUCKETS.map((b, i) => [b.key, results[i].leads])) as Record<string, Lead[]>;
  }, [extra]);

  /** After an action on a row: the board as it now stands. */
  const load = useCallback(async () => {
    try {
      setData(await fetchBuckets());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [fetchBuckets]);

  // On open and on every change of filter. The answer is applied in the
  // callback, and dropped if the filters moved on before it arrived - typing
  // in the search box fires several of these, and the last one must win.
  useEffect(() => {
    let live = true;
    fetchBuckets()
      .then((d) => {
        if (!live) return;
        setData(d);
        setError(null);
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : "Could not load. Try again."))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [fetchBuckets]);

  useEffect(() => {
    apiClient
      .get<Config>("/api/crm/config")
      .then(setConfig)
      // A failed config load costs the filters, not the board. The board is
      // what somebody came here for.
      .catch(() => undefined);
  }, []);

  async function push(l: Lead, days: number) {
    try {
      await apiClient.post(`/api/crm/leads/${l.id}/follow-up`, { at: inDays(days) });
      toast(`${l.name || l.phone} moved to ${days === 1 ? "tomorrow" : "next week"}`);
      await load();
    } catch (e) {
      toast.error("Could not move. Try again.", e instanceof Error ? e.message : undefined);
    }
  }

  async function drop(l: Lead) {
    try {
      await apiClient.put(`/api/crm/leads/${l.id}`, { next_follow_up_at: null });
      toast(`Follow-up for ${l.name || l.phone} removed`);
      await load();
    } catch (e) {
      toast.error("Could not remove. Try again.", e instanceof Error ? e.message : undefined);
    }
  }

  // "Start calling these" is a run over the follow-ups that are due - the
  // same people as the two top buckets, one after another on the call screen,
  // with the order and the place kept by the server.
  const router = useRouter();
  const [starting, setStarting] = useState(false);
  async function callThese() {
    setStarting(true);
    try {
      const s = await startRun({ kind: "follow_ups" });
      if (s.empty || !s.session) {
        toast.info("No one to call right now");
        setStarting(false);
        return;
      }
      if (s.resumed) toast.info("Continuing where you stopped");
      router.push(runHref(s.session.id));
    } catch (e) {
      toast.error("Could not start calling. Try again.", e instanceof Error ? e.message : undefined);
      setStarting(false);
    }
  }

  const overdueCount = data.overdue?.length ?? 0;
  const activeFilters = [batch, preacher, who, search.trim(), mineOnly].filter(Boolean).length;
  const clearFilters = () => {
    setBatch("");
    setPreacher("");
    setWho("");
    setSearch("");
    setMineOnly(false);
  };

  return (
    <div>
      <PageHeader
        eyebrow="Calling"
        title="Follow-ups"
        subtitle="People we said we would call back."
        actions={
          <>
            {/* Who the board is for, as a switch rather than a primary button.
                It used to be `mineOnly ? buttonPrimary : buttonSecondary`, so
                when it was on it looked exactly like "Start calling" beside it —
                two different things, one appearance. Greyed out rather than
                hidden when nobody is signed in, because there is then no id to
                filter on and a control that silently does nothing is worse. */}
            <SegmentedControl
              options={[
                { value: "everyone", label: "All" },
                { value: "mine", label: "Mine" },
              ]}
              value={mineOnly ? "mine" : "everyone"}
              onChange={(v) => setMineOnly(v === "mine")}
              className={me ? "" : "pointer-events-none opacity-45"}
            />
            <Button variant="secondary" icon="bell" onClick={() => setAdding(true)}>
              Add a promise
            </Button>
            <Button icon="phoneOutgoing" loading={starting} onClick={() => void callThese()}>
              Start calling
            </Button>
          </>
        }
      />

      {/* --------------------------------------------------------- narrowing */}
      {/* The sheet comes first because it is how the office thinks about its
          people — "the Janmashtami file", "last year's general donations" —
          and a board of four hundred callbacks is only workable one sheet at
          a time. */}
      <Toolbar onClear={clearFilters} activeCount={activeFilters}>
        <Field label="Sheet" className="min-w-[13rem] flex-1">
          <Select
            value={batch}
            onChange={setBatch}
            ariaLabel="Sheet"
            options={[
              { value: "", label: "All sheets" },
              { value: "none", label: "Not from a sheet" },
              ...(config?.batches ?? []).map((b) => ({
                value: b.id,
                label: batchName(b),
                hint: `${number(b.leads_added)} added`,
              })),
            ]}
          />
        </Field>

        {!!config?.preachers.length && (
          <Field label="Preacher" className="min-w-[10rem] flex-1">
            <Select
              value={preacher}
              onChange={setPreacher}
              ariaLabel="Preacher"
              options={[
                { value: "", label: "Any" },
                { value: "none", label: "No preacher" },
                ...config.preachers.map((p) => ({
                  value: p.id,
                  label: p.name ? `${p.code} · ${p.name}` : p.code,
                })),
              ]}
            />
          </Field>
        )}

        <Field label="Caller" className="min-w-[10rem] flex-1">
          <Select
            value={mineOnly ? (me ?? "") : who}
            onChange={(v) => {
              setMineOnly(false);
              setWho(v);
            }}
            ariaLabel="Caller"
            options={[
              { value: "", label: "All" },
              { value: "unassigned", label: "No caller" },
              ...(config?.users ?? []).map((u) => ({ value: u.id, label: u.name })),
            ]}
          />
        </Field>

        <Field label="Find" htmlFor="follow-ups-search" className="min-w-[10rem] flex-1">
          <SearchInput
            id="follow-ups-search"
            value={search}
            onChange={setSearch}
            placeholder="Name, mobile or city"
          />
        </Field>
      </Toolbar>

      {error && <Alert tone="danger">{error}</Alert>}

      {!loading && overdueCount === 0 && (
        <Alert tone="good" title="Nothing overdue." />
      )}

      <div className="space-y-6">
        {BUCKETS.map((b) => {
          const rows = data[b.key] ?? [];
          return (
            <section key={b.key}>
              {/* A section title above its list, like the iPhone's grouped lists: the heading is not inside the card. */}
              <div className="mb-2 flex items-baseline gap-2 px-1">
                <h2 className="text-xl font-bold tracking-tight text-ink">{b.title}</h2>
                {rows.length > 0 && <span className="text-sm font-medium tabular-nums text-ink-muted">{number(rows.length)}</span>}
                <span className="ml-auto text-xs text-ink-muted">{b.caption}</span>
              </div>
              <Card padded={false} className="overflow-hidden">
                {loading ? (
                  <div className="space-y-2 p-4">
                    {[0, 1, 2].map((i) => (
                      <Skeleton key={i} className="h-12 w-full" />
                    ))}
                  </div>
                ) : !rows.length ? (
                  <p className="px-4 py-4 text-sm text-ink-muted">Nothing here.</p>
                ) : (
                  <ul className="divide-y divide-line-soft">
                    {rows.map((l) => (
                      <li key={l.id} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-sunken">
                        <Avatar name={l.name || l.phone || "?"} size="lg" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <Link href={`/leads/${l.id}`} className="truncate text-[1rem] font-semibold text-ink hover:text-brand-700">
                              {l.name || l.phone}
                            </Link>
                            {l.status_label && <Badge tone="info">{l.status_label}</Badge>}
                          </div>
                          <p className="mt-0.5 text-[0.8125rem] text-ink-muted">
                            <span className={b.tone === "danger" ? "font-medium text-warn" : ""}>
                              {l.next_follow_up_at ? `${shortDate(l.next_follow_up_at)} · ${dueLabel(l.next_follow_up_at)}` : ""}
                            </span>
                            {l.donation_count ? <> · gave {currency(Number(l.total_donated ?? 0))}</> : null}
                          </p>
                          {(l.follow_up_note || l.remarks) && (
                            <p className="mt-0.5 truncate text-[0.8125rem] text-ink-soft">&ldquo;{l.follow_up_note || l.remarks}&rdquo;</p>
                          )}
                        </div>

                        {/* One round Call button, always in reach of a thumb, and the rest behind the dots. Call goes
                            through the call screen, so its outcome is logged and the board updates, instead of a bare
                            tel: link DRM never hears about. */}
                        <Link
                          href={callHref(l.id, "/follow-ups")}
                          aria-label={`Call ${l.name || l.phone}`}
                          className="grid h-11 w-11 flex-none place-items-center rounded-full bg-brand-600 text-white shadow-flat transition-colors hover:bg-brand-700 active:bg-brand-800"
                        >
                          <Icon name="phone" size={20} weight="fill" />
                        </Link>
                        <DropdownMenu
                          items={[
                            { label: "Tomorrow", icon: "clock", hint: "Move the follow-up", onSelect: () => void push(l, 1) },
                            { label: "Next week", icon: "calendar", hint: "Move the follow-up", onSelect: () => void push(l, 7) },
                            { label: "Remove follow-up", icon: "trash", tone: "danger", onSelect: () => void drop(l) },
                          ]}
                          trigger={({ open, toggle }) => (
                            <button
                              type="button"
                              onClick={toggle}
                              aria-expanded={open}
                              aria-haspopup="menu"
                              aria-label="More"
                              className="grid h-11 w-11 flex-none place-items-center rounded-full text-ink-muted transition-colors hover:bg-neutral-100"
                            >
                              <Icon name="more" size={22} weight="bold" />
                            </button>
                          )}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </section>
          );
        })}
      </div>

      {!loading && !Object.values(data).some((r) => r.length) && (
        <Card padded={false} className="mt-5">
          <EmptyState
            title={extra ? "No match" : "No follow-ups yet"}
            message={
              extra
                ? "Clear filters to see more."
                : "Follow-ups you add on calls show here."
            }
            action={
              <Link href="/calling/start" className={buttonClass("primary", "md")}>
                <Icon name="phoneOutgoing" size={15} />
                Start calling
              </Link>
            }
          />
        </Card>
      )}

      {adding && (
        <PromiseDialog
          users={config?.users ?? []}
          onClose={() => setAdding(false)}
          onDone={async () => {
            setAdding(false);
            toast.success("Promise saved");
            await load();
          }}
        />
      )}
    </div>
  );
}

/**
 * Recording a promise somebody made over the phone.
 *
 * THE SITUATION
 * The temple's phone rings. A donor says "I will give ten thousand on
 * Govardhan Puja, ring me that morning". Before this, DRM had nowhere to put
 * that: the caller would have had to find or create the lead, open it, set a
 * callback, then raise a reminder - four screens for one sentence - so it went
 * on paper and was remembered by whoever picked up.
 *
 * The date and the alerts are the substance here, not the contact details. A
 * name is optional; the number is not, because the number is the identity DRM
 * matches everything else on.
 */
function PromiseDialog({
  users,
  onClose,
  onDone,
}: {
  users: { id: string; name: string }[];
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [occasion, setOccasion] = useState("");
  const [note, setNote] = useState("");
  const [assignee, setAssignee] = useState("");
  // Default to a sensible hour rather than midnight: "the 12th" means the 12th
  // during the day, and a reminder timed at 00:00 fires the night before.
  const [when, setWhen] = useState(() => `${istDayPlus(7)}T10:00`);
  const [alerts, setAlerts] = useState<number[]>(DEFAULT_ALERTS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ready = phone.replace(/\D/g, "").length >= 10 && !!when;

  return (
    <Modal
      title="Add a promise"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!ready}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await apiClient.post("/api/crm/promises", {
                  phone,
                  name: name.trim() || undefined,
                  // datetime-local has no zone on it, so the hour is read as IST
                  // explicitly rather than in the browser's own - which is the
                  // temple's zone only as long as nobody opens this abroad.
                  due_at: istInputToISO(when),
                  expected_amount: amount ? Number(amount) : undefined,
                  occasion: occasion.trim() || undefined,
                  note: note.trim() || undefined,
                  assigned_to: assignee || undefined,
                  lead_times: alerts,
                });
                await onDone();
              } catch (e) {
                setError(e instanceof Error ? e.message : "Could not save. Try again.");
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      {error && <Alert tone="danger">{error}</Alert>}



      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Mobile Number" htmlFor="promise-phone" required>
          <Input
            id="promise-phone"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/[^\d+\s-]/g, ""))}
            placeholder="98480 12345"
            inputMode="tel"
            className="tabular-nums"
          />
        </Field>
        <Field label="Donor Name" htmlFor="promise-name">
          <Input
            id="promise-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Optional"
          />
        </Field>

        <Field label="Date and time" htmlFor="promise-when" required>
          <Input
            id="promise-when"
            type="datetime-local"
            value={when}
            onChange={(e) => setWhen(e.target.value)}
          />
        </Field>
        <Field label="Amount" htmlFor="promise-amount">
          <Input
            id="promise-amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/\D/g, ""))}
            placeholder="Optional"
            inputMode="numeric"
            className="tabular-nums"
          />
        </Field>

        <Field label="Occasion" htmlFor="promise-occasion">
          <Input
            id="promise-occasion"
            value={occasion}
            onChange={(e) => setOccasion(e.target.value)}
            placeholder="e.g. Govardhan Puja, after salary day"
          />
        </Field>
        <Field label="Caller">
          <Select
            value={assignee}
            onChange={setAssignee}
            ariaLabel="Caller"
            options={[{ value: "", label: "Me" }, ...users.map((u) => ({ value: u.id, label: u.name }))]}
          />
        </Field>

        <Field label="Note" htmlFor="promise-note" className="sm:col-span-2">
          <Textarea
            id="promise-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder="What they said"
          />
        </Field>

        {/* The alerts. More than one, because a promise made weeks out needs
            warning long before the morning it falls due — which is the whole
            reason this is a reminder and not just a date on a board. */}
        <Field label="Remind me" className="sm:col-span-2">
          <div className="mt-1.5">
            <AlertPicker value={alerts} onChange={setAlerts} options={ALERT_OPTIONS} />
          </div>
        </Field>
      </div>
    </Modal>
  );
}
