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
import { currency, number } from "@/lib/format";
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
  SkeletonRows,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
  Tabs,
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
}
interface UpcomingResponse {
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

const when = (days: number) => (days === 0 ? "Today" : days === 1 ? "Tomorrow" : `In ${days} days`);
const dayMonth = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

/** wa.me wants the number with its country code and no plus. */
const waLink = (phone: string) => `https://wa.me/91${phone.replace(/\D/g, "").slice(-10)}`;

export default function OccasionsPage() {
  const [tab, setTab] = useState<"upcoming" | "add">("upcoming");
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
          { key: "add", label: "Add birthdays" },
        ]}
        value={tab}
        onChange={(k) => setTab(k as "upcoming" | "add")}
        className="mb-4"
      />
      {tab === "upcoming" ? <ComingUp onAdd={() => setTab("add")} /> : <AddDates />}
    </div>
  );
}

function ComingUp({ onAdd }: { onAdd: () => void }) {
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
          <Th align="right">Reach out</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={6} cols={5} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={5}>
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
                <Td align="right">
                  <div className="flex items-center justify-end gap-2">
                    <Button size="sm" icon="phone" onClick={() => void call(r)} loading={calling === r.id} disabled={calling !== null}>
                      Call
                    </Button>
                    <a className={buttonClass("whatsapp", "sm")} href={waLink(r.phone)} target="_blank" rel="noreferrer">
                      WhatsApp
                    </a>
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
