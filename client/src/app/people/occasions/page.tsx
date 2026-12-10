"use client";

// Donor birthdays.
//
// Only donors who came through the temple's two sites (harekrishnavizag.org and annadan). Two tabs:
//   Coming up   who has a birthday in the next days - ring them, or send a greeting
//   Add dates   donors with no birthday saved, biggest givers first - ask on the call, type it here
// Anniversaries are not shown for now. Most donors have no birthday saved yet, so the second tab is what makes the first one worth opening.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiClient } from "@/lib/api";
import { callHref } from "@/lib/calling";
import { useAuth } from "@/lib/auth-context";
import { currency, number, relativeDate, shortDate } from "@/lib/format";
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  buttonSecondary,
  Card,
  EmptyState,
  Input,
  PageHeader,
  Pagination,
  SearchInput,
  SegmentedControl,
  Select,
  SkeletonRows,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
  Tabs,
  Toggle,
  Toolbar,
} from "@/components/ui";

interface Upcoming {
  id: string;
  name: string;
  phone: string;
  kind: "birthday" | "anniversary";
  next_on: string;
  days_until: number;
  years: number | null;
  last_seva: string | null;
  lifetime_total: string | number | null;
  greeted_at: string | null;
  greet_status: string | null;
  link_gifts: number;
  link_amount: string | number;
  link_sent_at: string | null;
  link_sent_by: string | null;
  recent_gift_amount: string | number | null;
  recent_gift_at: string | null;
}
interface UpcomingResponse {
  /** The normal link, for an admin; null for a caller (who sends the tracked birthday link) and until it is set. */
  share_link: string | null;
  birthday_link_id: string;
  rows: Upcoming[];
  coverage: { donors: number; with_birthday: number; with_anniversary: number };
}
interface Missing {
  id: string;
  name: string;
  phone: string;
  date_of_birth: string | null;
  anniversary_date: string | null;
  last_seva: string | null;
  lifetime_total: string | number | null;
}
interface MissingResponse {
  rows: Missing[];
  total: number;
  page: number;
  totalPages: number;
}

const when = (days: number) =>
  days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday" : days < 0 ? `${-days} days ago` : `In ${days} days`;
const dayMonth = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

/** wa.me wants the number with its country code and no plus. */
const waLink = (phone: string, text?: string) =>
  `https://wa.me/91${phone.replace(/\D/g, "").slice(-10)}${text ? `?text=${encodeURIComponent(text)}` : ""}`;

/** What an admin sends from here: the temple's normal donation link. (A caller sends the tracked birthday link instead.) */
const greetingText = (name: string, link: string) =>
  `Hare Krishna ${name} 🙏\n\nWishing you a very happy birthday! May Lord Krishna bless you and your family.\n\nIf you would like to celebrate by serving the Lord, you can offer a seva here:\n${link}`;

/** Did the greeting go, and has the donor given through its link? The caller sees this before ringing. */
function GiftStatus({ r }: { r: Upcoming }) {
  const gave = r.link_gifts > 0;
  const passed = r.days_until <= 0;
  return (
    <div className="flex flex-col items-start gap-1">
      {r.greeted_at ? (
        <Badge tone={r.greet_status === "failed" ? "danger" : "neutral"}>
          {r.greet_status === "failed" ? "Greeting not delivered" : r.greet_status === "read" ? "Greeting read" : r.greet_status === "delivered" ? "Greeting delivered" : "Greeting sent"}
        </Badge>
      ) : null}
      {r.link_sent_at ? <Badge tone="info">Link sent{r.link_sent_by ? ` by ${r.link_sent_by}` : ""} · {relativeDate(r.link_sent_at)}</Badge> : null}
      {!gave && r.recent_gift_at ? (
        <Badge tone="info">Already gave {currency(r.recent_gift_amount)} · {relativeDate(r.recent_gift_at)}</Badge>
      ) : null}
      {gave ? (
        <Badge tone="good">Donated {currency(r.link_amount)} through the link</Badge>
      ) : passed && !r.recent_gift_at ? (
        <Badge tone="warn">{r.greeted_at ? "Not donated yet" : "No gift through the link"}</Badge>
      ) : null}
      {!r.greeted_at && !r.link_sent_at && !gave && !r.recent_gift_at && !passed ? <span className="text-xs text-ink-faint">—</span> : null}
    </div>
  );
}

export default function OccasionsPage() {
  const { user } = useAuth();
  const [tab, setTab] = useState<"upcoming" | "gifts" | "add" | "greeting">("upcoming");
  return (
    <div>
      <PageHeader
        eyebrow="Donors"
        title="Donor birthdays"
        subtitle="Donors from harekrishnavizag.org and the Annadan site"
        actions={
          <Link href="/people" className={buttonSecondary}>
            All people
          </Link>
        }
      />
      <Tabs
        items={[
          { key: "upcoming", label: "Coming up" },
          { key: "gifts", label: "Birthday gifts" },
          { key: "add", label: "Add birthdays" },
          ...(user?.role === "admin" ? [{ key: "greeting", label: "WhatsApp greeting" }] : []),
        ]}
        value={tab}
        onChange={(k) => setTab(k as "upcoming" | "gifts" | "add" | "greeting")}
        className="mb-4"
      />
      {tab === "upcoming" ? <ComingUp onAdd={() => setTab("add")} /> : tab === "gifts" ? <BirthdayGifts /> : tab === "add" ? <AddDates /> : <GreetingSettings />}
    </div>
  );
}

function ComingUp({ onAdd }: { onAdd: () => void }) {
  const { user } = useAuth();
  const isCaller = user?.role === "caller";
  const [days, setDays] = useState<"7" | "30" | "90">("30");
    const [data, setData] = useState<UpcomingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const [calling, setCalling] = useState<string | null>(null);

  // The call screen, not a bare tel: link: it dials, times and records the call and asks how it went.
  async function call(r: Upcoming) {
    setCalling(r.id);
    setError(null);
    try {
      const res = await apiClient.post<{ lead_id: string }>(`/api/occasions/${r.id}/call`, {});
      router.push(callHref(res.lead_id, "/people/occasions"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open this donor. Try again.");
      setCalling(null);
    }
  }

  // A caller sends the "Birthday wishes" link the way they send any link from the call screen: DRM gives the send its
  // own code, so what the donor gives counts for them and the list can tell who has already been sent it.
  async function sendLink(r: Upcoming) {
    if (!data) return;
    // Gave in the days around the birthday (say, on a follow-up call): a link on top of that looks careless.
    if (r.recent_gift_at && r.link_gifts === 0 && !window.confirm(`${r.name} already gave ${currency(r.recent_gift_amount)} ${relativeDate(r.recent_gift_at)}. Send the birthday link anyway?`)) return;
    setCalling(`wa-${r.id}`);
    setError(null);
    try {
      const claimed = await apiClient.post<{ lead_id: string }>(`/api/occasions/${r.id}/call`, {});
      const sent = await apiClient.post<{ wa_url: string }>(`/api/crm/leads/${claimed.lead_id}/send-link`, { link_id: data.birthday_link_id });
      window.open(sent.wa_url, "_blank", "noopener,noreferrer");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not make the message. Try again.");
    } finally {
      setCalling(null);
    }
  }

  const load = useCallback(async () => {
    try {
      setData(await apiClient.get<UpcomingResponse>(`/api/occasions/upcoming?days=${days}&kind=birthday`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const cov = data?.coverage;
  const pct = cov && cov.donors ? Math.round((cov.with_birthday / cov.donors) * 100) : 0;

  return (
    <>
      {error && <Alert tone="danger">{error}</Alert>}
      {cov && (
        <Alert tone="info" className="mb-4">
          {number(cov.with_birthday)} of {number(cov.donors)} donors ({pct}%) have a birthday saved.{" "}
          <button type="button" className="font-medium underline" onClick={onAdd}>
            Add more birthdays
          </button>
        </Alert>
      )}
      <Toolbar>
        <SegmentedControl
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            { value: "7", label: "7 days" },
            { value: "30", label: "30 days" },
            { value: "90", label: "90 days" },
          ]}
        />
      </Toolbar>
      <TableShell>
        <Thead>
          <Th>When</Th>
          <Th>Donor</Th>
          <Th>Age</Th>
          <Th>Last seva</Th>
          <Th>Greeting &amp; gift</Th>
          <Th align="right">Reach out</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={6} cols={6} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={6}>
                <EmptyState icon="calendar" title="Nothing coming up" message="No birthdays in this time." />
              </td>
            </tr>
          </tbody>
        ) : (
          <Tbody>
            {data.rows.map((r) => (
              <tr key={`${r.id}-${r.kind}`}>
                <Td>
                  <span className={r.days_until === 0 ? "font-semibold text-brand-700" : "font-medium text-ink"}>{when(r.days_until)}</span>
                  <span className="block text-2xs text-ink-faint">{dayMonth(r.next_on)}</span>
                </Td>
                <Td>
                  <Link href={`/people/${r.id}`} className="font-medium text-ink hover:text-brand-700">
                    {r.name}
                  </Link>
                  <span className="block text-2xs tabular-nums text-ink-faint">{r.phone}</span>
                </Td>
                <Td className="text-xs text-ink-muted">{r.years ? `Turning ${r.years}` : "—"}</Td>
                <Td className="text-xs text-ink-muted">{r.last_seva || "—"}</Td>
                <Td>
                  <GiftStatus r={r} />
                </Td>
                <Td align="right">
                  <div className="flex items-center justify-end gap-2">
                    <Button size="sm" icon="phone" onClick={() => void call(r)} loading={calling === r.id} disabled={calling !== null}>
                      Call
                    </Button>
                    {isCaller ? (
                      <Button variant="whatsapp" size="sm" onClick={() => void sendLink(r)} loading={calling === `wa-${r.id}`} disabled={calling !== null}>
                        WhatsApp
                      </Button>
                    ) : (
                      <a className={buttonClass("whatsapp", "sm")} href={waLink(r.phone, data.share_link ? greetingText(r.name, data.share_link) : undefined)} target="_blank" rel="noreferrer">
                        WhatsApp
                      </a>
                    )}
                  </div>
                </Td>
              </tr>
            ))}
          </Tbody>
        )}
      </TableShell>
    </>
  );
}

function AddDates() {
    const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<MissingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What is typed in each row, and which rows have been saved.
  const [typed, setTyped] = useState<Record<string, { dob?: string }>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ missing: "birthday", page: String(page), limit: "25", ...(search ? { search } : {}) });
      setData(await apiClient.get<MissingResponse>(`/api/occasions/missing?${q}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [page, search]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(r: Missing) {
    const t = typed[r.id] ?? {};
    const body: Record<string, string> = {};
    if (t.dob) body.date_of_birth = t.dob;
    if (!Object.keys(body).length) return;
    setSaving(r.id);
    setError(null);
    try {
      await apiClient.put(`/api/occasions/${r.id}/dates`, body);
      setSaved((s) => ({ ...s, [r.id]: true }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
    } finally {
      setSaving(null);
    }
  }

  const set = (id: string, v: string) => setTyped((t) => ({ ...t, [id]: { dob: v } }));
  const today = new Date().toISOString().slice(0, 10);

  return (
    <>
      {error && <Alert tone="danger">{error}</Alert>}
      <Card className="mb-4">
        <p className="text-sm text-ink-muted">
          Ask the donor on the call, then type the birthday here. Biggest givers are first. A saved birthday goes to the donor&apos;s
          profile and to the temple site.
        </p>
      </Card>
      <Toolbar>
        <SearchInput
          value={search}
          onChange={(v) => {
            setSearch(v);
            setPage(1);
          }}
          placeholder="Search name or mobile number"
        />
      </Toolbar>
      <TableShell>
        <Thead>
          <Th>Donor</Th>
          <Th>Last seva</Th>
          <Th>Birthday</Th>
          <Th align="right">Save</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={6} cols={4} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={4}>
                <EmptyState icon="calendar" title="Nobody to add" message="Every donor here has a birthday saved." />
              </td>
            </tr>
          </tbody>
        ) : (
          <Tbody>
            {data.rows.map((r) => (
              <tr key={r.id}>
                <Td>
                  <Link href={`/people/${r.id}`} className="font-medium text-ink hover:text-brand-700">
                    {r.name}
                  </Link>
                  <span className="block text-2xs tabular-nums text-ink-faint">
                    {r.phone}
                    {r.lifetime_total ? ` · ${currency(r.lifetime_total)} given` : ""}
                  </span>
                </Td>
                <Td className="text-xs text-ink-muted">{r.last_seva || "—"}</Td>
                <Td>
                  {r.date_of_birth ? (
                    <span className="text-xs text-ink-muted">{r.date_of_birth}</span>
                  ) : (
                    <Input type="date" max={today} value={typed[r.id]?.dob ?? ""} onChange={(e) => set(r.id, e.target.value)} className="!h-8 !w-40 !px-2.5 !text-[0.8125rem]" />
                  )}
                </Td>
                <Td align="right">
                  {saved[r.id] ? (
                    <Badge tone="good">Saved</Badge>
                  ) : (
                    <Button
                      size="sm"
                      onClick={() => void save(r)}
                      loading={saving === r.id}
                      disabled={saving !== null || !typed[r.id]?.dob}
                    >
                      Save
                    </Button>
                  )}
                </Td>
              </tr>
            ))}
          </Tbody>
        )}
      </TableShell>
      {data && data.totalPages > 1 && <Pagination page={data.page} limit={25} total={data.total} totalPages={data.totalPages} onPage={setPage} unit="donors" />}
    </>
  );
}

interface GreetingData {
  settings: { enabled: boolean; template: string; language: string; has_image: boolean; greeting_link: string; utm_campaigns: string[]; skip_if_gave_days: number };
  templates: { name: string; language: string; body: string; header: string | null }[];
  today: { person_id: string; name: string; phone: string; status: string; error: string | null }[];
}

const toBase64 = (file: File) =>
  new Promise<string>((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(",")[1] ?? "");
    r.onerror = () => bad(new Error("Could not read that picture."));
    r.readAsDataURL(file);
  });

/** The WhatsApp birthday greeting: sent at 5:30 AM to site donors whose birthday it is. Admin only. */
function GreetingSettings() {
  const [data, setData] = useState<GreetingData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [greetingLink, setGreetingLink] = useState("");
  const [campaigns, setCampaigns] = useState("");
  const [skipDays, setSkipDays] = useState("7");
  const [template, setTemplate] = useState("");
  const [picture, setPicture] = useState<File | null>(null);
  const [testPhone, setTestPhone] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await apiClient.get<GreetingData>("/api/occasions/greetings");
      setData(d);
      setGreetingLink(d.settings.greeting_link);
      setCampaigns(d.settings.utm_campaigns.join(", "));
      setSkipDays(String(d.settings.skip_if_gave_days));
      setTemplate(d.settings.template ? `${d.settings.template}|${d.settings.language}` : "");
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run<T>(what: string, fn: () => Promise<T>, done: (r: T) => string) {
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      setNote(done(await fn()));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const chosen = data?.templates.find((t) => `${t.name}|${t.language}` === template);
  const save = () =>
    run(
      "save",
      async () => {
        const [name, language] = template ? template.split("|") : ["", "en_US"];
        return apiClient.put("/api/occasions/greetings", {
          greeting_link: greetingLink,
          utm_campaigns: campaigns,
          skip_if_gave_days: skipDays,
          template: name,
          language,
          ...(picture ? { image: { base64: await toBase64(picture), mime: picture.type, filename: picture.name } } : {}),
        });
      },
      () => "Saved.",
    );

  if (!data) return error ? <Alert tone="danger">{error}</Alert> : <SkeletonRows rows={4} cols={2} />;
  const s = data.settings;
  const today = data.today;

  return (
    <div className="space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      {note && <Alert tone="good">{note}</Alert>}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-medium text-ink">Send a WhatsApp birthday greeting every morning at 5:30 AM</p>
            <p className="mt-1 text-sm text-ink-muted">
              To donors of harekrishnavizag.org and the Annadan site whose birthday it is. Once a year each, and never to
              anyone who asked to stop WhatsApp messages or is marked do-not-call.
            </p>
          </div>
          <Toggle
            on={s.enabled}
            label="Send birthday greetings"
            disabled={busy !== null}
            onChange={(v) => void run("toggle", () => apiClient.put("/api/occasions/greetings", { enabled: v }), () => (v ? "Greetings are on." : "Greetings are off."))}
          />
        </div>
      </Card>

      <Card>
        <p className="mb-1 font-medium text-ink">1. The donation link</p>
        <p className="mb-3 text-sm text-ink-muted">
          Paste the temple&apos;s short link, already tagged. It is sent exactly as pasted. Callers do not use it: they send the
          &quot;Birthday wishes&quot; link from their links list, and every send carries its own code so the gift counts for them.
        </p>
        <div className="space-y-3">
          <div>
            <p className="mb-1 text-sm font-medium text-ink-soft">Normal link</p>
            <Input value={greetingLink} onChange={(e) => setGreetingLink(e.target.value)} placeholder="https://…" className="max-w-xl" />
            <p className="mt-1 text-xs text-ink-faint">Put it on the template&apos;s button in Omni Suite. It is also what an admin sends from the birthday list.</p>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium text-ink-soft">Campaign name the normal link carries</p>
            <Input value={campaigns} onChange={(e) => setCampaigns(e.target.value)} placeholder="birthday, birthday-caller" className="max-w-xl" />
            <p className="mt-1 text-xs text-ink-faint">The utm_campaign of the normal link (several can be separated by commas). A gift with it is shown as &quot;donated through the link&quot;.</p>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium text-ink-soft">Skip donors who gave recently</p>
            <div className="flex items-center gap-2">
              <Input value={skipDays} onChange={(e) => setSkipDays(e.target.value.replace(/\D/g, ""))} inputMode="numeric" className="w-20" />
              <span className="text-sm text-ink-muted">days</span>
            </div>
            <p className="mt-1 text-xs text-ink-faint">
              A donor who gave in this many days before their birthday (say, on a caller&apos;s follow-up) is not sent the greeting with a donation
              link. They show below as skipped. 0 turns this off. Callers are asked to confirm before sending the link to such a donor.
            </p>
          </div>
        </div>
      </Card>

      <Card>
        <p className="mb-3 font-medium text-ink">2. The approved template</p>
        <Select
          value={template}
          onChange={setTemplate}
          placeholder="Choose the template"
          options={data.templates.map((t) => ({ value: `${t.name}|${t.language}`, label: t.name }))}
          className="max-w-md"
        />
        {!data.templates.length && (
          <p className="mt-2 text-sm text-ink-muted">
            No usable template yet. Create one in Omni Suite with one fill-in, {"{{1}}"} for the donor&apos;s name, and wait for Meta to approve it.
          </p>
        )}
        {chosen && <p className="mt-3 whitespace-pre-line rounded-lg bg-sunken px-3 py-2 text-sm text-ink-soft">{chosen.body}</p>}
        {chosen?.header === "IMAGE" && (
          <div className="mt-3">
            <p className="mb-1 text-sm text-ink-muted">
              This template has a picture at the top. {s.has_image ? "A picture is saved; choose another to replace it." : "Attach the picture."}
            </p>
            <input type="file" accept="image/jpeg,image/png" onChange={(e) => setPicture(e.target.files?.[0] ?? null)} className="text-sm" />
          </div>
        )}
        <div className="mt-4">
          <Button onClick={() => void save()} loading={busy === "save"} disabled={busy !== null}>
            Save
          </Button>
        </div>
      </Card>

      <Card>
        <p className="mb-3 font-medium text-ink">3. Try it first</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input value={testPhone} onChange={(e) => setTestPhone(e.target.value)} placeholder="Your mobile number" inputMode="numeric" className="max-w-52" />
          <Button
            variant="secondary"
            loading={busy === "test"}
            disabled={busy !== null || !s.template}
            onClick={() => void run("test", () => apiClient.post("/api/occasions/greetings/test", { phone: testPhone }), () => "Test sent. Check your WhatsApp.")}
          >
            Send me a test
          </Button>
          <Button
            variant="secondary"
            loading={busy === "run"}
            disabled={busy !== null || !s.enabled}
            onClick={() => void run("run", () => apiClient.post<{ sent: number }>("/api/occasions/greetings/run", {}), (r) => (r.sent ? `Sent to ${r.sent} donor${r.sent === 1 ? "" : "s"}.` : "Nobody left to greet today."))}
          >
            Send today&apos;s greetings now
          </Button>
        </div>
      </Card>

      <Card>
        <p className="mb-3 font-medium text-ink">Greeted today ({today.length})</p>
        {!today.length ? (
          <p className="text-sm text-ink-muted">Nobody yet today.</p>
        ) : (
          <div className="divide-y divide-line-soft text-sm">
            {today.map((t) => (
              <div key={t.person_id} className="flex items-center justify-between gap-3 py-2">
                <span>
                  <Link href={`/people/${t.person_id}`} className="font-medium text-ink hover:text-brand-700">
                    {t.name}
                  </Link>
                  <span className="ml-2 text-xs tabular-nums text-ink-faint">{t.phone}</span>
                </span>
                <span className="flex items-center gap-2">
                  {t.status === "skipped" && t.error ? <span className="text-xs text-ink-muted">{t.error}</span> : null}
                  <Badge tone={t.status === "failed" ? "danger" : t.status === "skipped" ? "warn" : t.status === "pending" ? "neutral" : "good"}>{t.status === "pending" ? "Sending" : t.status === "skipped" ? "Not sent" : t.status}</Badge>
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

interface GiftRow {
  gift_id: string;
  amount: string | number;
  created_at: string;
  purpose: string | null;
  person_id: string;
  name: string;
  phone: string;
  sent_by: string | null;
  via: "greeting" | "caller";
}
interface GiftsResponse {
  days: number;
  totals: { greeted: number; skipped: number; caller_sends: number; gifts: number; amount: number; donors: number };
  rows: GiftRow[];
}

/** What the birthday outreach brought in, like Donor care's "gave since": every gift that came through the birthday link. */
function BirthdayGifts() {
  const [days, setDays] = useState<"30" | "90" | "365">("30");
  const [data, setData] = useState<GiftsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiClient.get<GiftsResponse>(`/api/occasions/results?days=${days}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const t = data?.totals;
  return (
    <>
      {error && <Alert tone="danger">{error}</Alert>}
      <Toolbar>
        <SegmentedControl
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            { value: "30", label: "30 days" },
            { value: "90", label: "90 days" },
            { value: "365", label: "1 year" },
          ]}
        />
      </Toolbar>
      {t && (
        <Card className="mb-4">
          <p className="text-sm text-ink-muted">
            <span className="font-semibold text-ink">{number(t.donors)} donor{t.donors === 1 ? "" : "s"}</span> gave{" "}
            <span className="font-semibold text-ink">{currency(t.amount)}</span> in {number(t.gifts)} gift{t.gifts === 1 ? "" : "s"} through the birthday
            link. Greetings sent: {number(t.greeted)} · links sent by callers: {number(t.caller_sends)}
            {t.skipped ? ` · not sent because the donor had just given: ${number(t.skipped)}` : ""}.
          </p>
        </Card>
      )}
      <TableShell>
        <Thead>
          <Th>Date</Th>
          <Th>Donor</Th>
          <Th>Amount</Th>
          <Th>Came from</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={5} cols={4} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={4}>
                <EmptyState icon="calendar" title="No gifts yet" message="Gifts made through the birthday link will appear here." />
              </td>
            </tr>
          </tbody>
        ) : (
          <Tbody>
            {data.rows.map((g) => (
              <tr key={g.gift_id}>
                <Td className="text-xs text-ink-muted">{shortDate(g.created_at)}</Td>
                <Td>
                  <Link href={`/people/${g.person_id}`} className="font-medium text-ink hover:text-brand-700">
                    {g.name}
                  </Link>
                  <span className="block text-2xs tabular-nums text-ink-faint">{g.phone}</span>
                </Td>
                <Td className="font-medium text-ink">{currency(g.amount)}</Td>
                <Td>
                  <Badge tone={g.via === "caller" ? "info" : "brand"}>{g.via === "caller" ? `Link sent by ${g.sent_by ?? "a caller"}` : "WhatsApp greeting"}</Badge>
                </Td>
              </tr>
            ))}
          </Tbody>
        )}
      </TableShell>
    </>
  );
}
