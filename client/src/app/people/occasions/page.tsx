"use client";

// Donor birthdays and wedding anniversaries.
//
// Only donors who came through the temple's two sites (harekrishnavizag.org and annadan). Two tabs:
//   Coming up   who has a birthday or anniversary in the next days - ring them, or send a greeting
//   Add dates   donors with no date saved, biggest givers first - ask on the call, type it here
// Most donors have no birthday saved yet, so the second tab is what makes the first one worth opening.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { currency, number } from "@/lib/format";
import {
  Alert,
  Badge,
  Button,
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
        title="Birthdays & anniversaries"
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
          { key: "add", label: "Add dates" },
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
  const [kind, setKind] = useState<"all" | "birthday" | "anniversary">("all");
  const [data, setData] = useState<UpcomingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiClient.get<UpcomingResponse>(`/api/occasions/upcoming?days=${days}&kind=${kind}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [days, kind]);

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
          {number(cov.with_birthday)} of {number(cov.donors)} donors ({pct}%) have a birthday saved and{" "}
          {number(cov.with_anniversary)} have an anniversary.{" "}
          <button type="button" className="font-medium underline" onClick={onAdd}>
            Add more dates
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
        <SegmentedControl
          size="sm"
          value={kind}
          onChange={setKind}
          options={[
            { value: "all", label: "All" },
            { value: "birthday", label: "Birthdays" },
            { value: "anniversary", label: "Anniversaries" },
          ]}
        />
      </Toolbar>
      <TableShell>
        <Thead>
          <Th>When</Th>
          <Th>Donor</Th>
          <Th>Occasion</Th>
          <Th>Last seva</Th>
          <Th align="right">Reach out</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={6} cols={5} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={5}>
                <EmptyState icon="calendar" title="Nothing coming up" message="No birthdays or anniversaries in this time." />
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
                <Td>
                  <Badge tone={r.kind === "birthday" ? "brand" : "neutral"}>{r.kind === "birthday" ? "Birthday" : "Anniversary"}</Badge>
                  {r.years ? (
                    <span className="ml-2 text-xs text-ink-muted">
                      {r.kind === "birthday" ? `turning ${r.years}` : `${r.years} years`}
                    </span>
                  ) : null}
                </Td>
                <Td className="text-xs text-ink-muted">{r.last_seva || "—"}</Td>
                <Td align="right">
                  <div className="flex justify-end gap-1">
                    <a className={buttonSecondary} href={`tel:+91${r.phone}`}>
                      Call
                    </a>
                    <a className={buttonSecondary} href={waLink(r.phone)} target="_blank" rel="noreferrer">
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
  const [missing, setMissing] = useState<"either" | "birthday" | "anniversary">("either");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<MissingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What is typed in each row, and which rows have been saved.
  const [typed, setTyped] = useState<Record<string, { dob?: string; ann?: string }>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ missing, page: String(page), limit: "25", ...(search ? { search } : {}) });
      setData(await apiClient.get<MissingResponse>(`/api/occasions/missing?${q}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [missing, page, search]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(r: Missing) {
    const t = typed[r.id] ?? {};
    const body: Record<string, string> = {};
    if (t.dob) body.date_of_birth = t.dob;
    if (t.ann) body.anniversary_date = t.ann;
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

  const set = (id: string, k: "dob" | "ann", v: string) => setTyped((t) => ({ ...t, [id]: { ...t[id], [k]: v } }));
  const today = new Date().toISOString().slice(0, 10);

  return (
    <>
      {error && <Alert tone="danger">{error}</Alert>}
      <Card className="mb-4">
        <p className="text-sm text-ink-muted">
          Ask the donor on the call, then type the date here. Biggest givers are first. A saved date goes to the donor&apos;s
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
        <SegmentedControl
          size="sm"
          value={missing}
          onChange={(v) => {
            setMissing(v);
            setPage(1);
          }}
          options={[
            { value: "either", label: "Any missing" },
            { value: "birthday", label: "No birthday" },
            { value: "anniversary", label: "No anniversary" },
          ]}
        />
      </Toolbar>
      <TableShell>
        <Thead>
          <Th>Donor</Th>
          <Th>Last seva</Th>
          <Th>Birthday</Th>
          <Th>Anniversary</Th>
          <Th align="right">Save</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={6} cols={5} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={5}>
                <EmptyState icon="calendar" title="Nobody to add" message="Every donor here has these dates." />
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
                    <Input type="date" max={today} value={typed[r.id]?.dob ?? ""} onChange={(e) => set(r.id, "dob", e.target.value)} className="h-9" />
                  )}
                </Td>
                <Td>
                  {r.anniversary_date ? (
                    <span className="text-xs text-ink-muted">{r.anniversary_date}</span>
                  ) : (
                    <Input type="date" max={today} value={typed[r.id]?.ann ?? ""} onChange={(e) => set(r.id, "ann", e.target.value)} className="h-9" />
                  )}
                </Td>
                <Td align="right">
                  {saved[r.id] ? (
                    <Badge tone="good">Saved</Badge>
                  ) : (
                    <Button
                      size="xs"
                      onClick={() => void save(r)}
                      loading={saving === r.id}
                      disabled={saving !== null || !(typed[r.id]?.dob || typed[r.id]?.ann)}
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
