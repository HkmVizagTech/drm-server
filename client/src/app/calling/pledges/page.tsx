"use client";

// Pledge tracker: what donors promised on a call, and whether they gave. The promise is the one a caller saves with
// a call (date, amount, occasion); this page checks it against the donor's gifts (server: routes/pledges.ts).

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { currency, number, shortDate } from "@/lib/format";
import { formatPhone } from "@/lib/calling";
import {
  Alert,
  Badge,
  buttonSecondary,
  Card,
  EmptyState,
  PageHeader,
  SegmentedControl,
  SkeletonRows,
  StatTile,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
  Toolbar,
} from "@/components/ui";

type State = "kept" | "part" | "overdue" | "today" | "coming";
interface Row {
  id: string;
  lead_id: string;
  name: string;
  phone: string;
  title: string;
  occasion: string | null;
  promised: number | null;
  due_at: string;
  made_at: string;
  owner: string | null;
  gifts: number;
  received: number;
  first_gift_at: string | null;
  state: State;
  short_by: number | null;
  do_not_call: boolean;
}
interface Board {
  days: number;
  totals: {
    count: number;
    promised: number;
    received: number;
    by_state: Record<State, number>;
    overdue_amount: number;
  };
  by_caller: { name: string; count: number; kept: number; part: number; overdue: number; promised: number; received: number }[];
  rows: Row[];
}

const STATE: Record<State, { label: string; tone: "good" | "warn" | "danger" | "info" | "neutral" }> = {
  kept: { label: "Kept", tone: "good" },
  part: { label: "Part given", tone: "warn" },
  overdue: { label: "Overdue", tone: "danger" },
  today: { label: "Due today", tone: "info" },
  coming: { label: "Coming", tone: "neutral" },
};
// Overdue and due today first: those are the ones somebody should ring.
const ORDER: State[] = ["overdue", "today", "part", "coming", "kept"];

export default function PledgesPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [days, setDays] = useState<"30" | "90" | "180">("90");
  const [show, setShow] = useState<"open" | "all">("open");
  const [data, setData] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiClient.get<Board>(`/api/pledges?days=${days}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load. Try again.");
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const t = data?.totals;
  const rows = (data?.rows ?? [])
    .filter((r) => (show === "all" ? true : r.state !== "kept"))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (a.due_at < b.due_at ? -1 : 1));
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

  return (
    <div>
      <PageHeader
        eyebrow="Calling"
        title="Pledges"
        subtitle={isAdmin ? "What donors promised on calls, and whether they gave" : "Your promises from donors, and whether they gave"}
        actions={
          <Link href="/calling/reminders" className={buttonSecondary}>
            Reminders
          </Link>
        }
      />
      {error && <Alert tone="danger">{error}</Alert>}
      <Toolbar>
        <SegmentedControl
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            { value: "30", label: "Made in 30 days" },
            { value: "90", label: "90 days" },
            { value: "180", label: "6 months" },
          ]}
        />
        <SegmentedControl
          size="sm"
          value={show}
          onChange={setShow}
          options={[
            { value: "open", label: "Still to come" },
            { value: "all", label: "All" },
          ]}
        />
      </Toolbar>

      {t && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatTile label="Promised" value={currency(t.promised)} sub={`${number(t.count)} promise${t.count === 1 ? "" : "s"}`} />
            <StatTile label="Given since" value={currency(t.received)} sub={pct(t.received, t.promised) + " of promised"} />
            <StatTile label="Overdue" value={number(t.by_state.overdue)} sub={`${currency(t.overdue_amount)} promised`} accent={t.by_state.overdue ? "danger" : "default"} />
            <StatTile label="Due today" value={number(t.by_state.today)} sub={`${number(t.by_state.kept)} kept so far`} />
          </div>
          <Card className="mb-4">
            <p className="text-sm text-ink-muted">
              A promise is <b className="text-ink">kept</b> when the donor gives what they said (any gift, if no amount was said) after the promise was
              made. Website, QR and other gifts all count, matched by phone number. A gift counts for the latest promise before it.
            </p>
          </Card>
        </>
      )}

      {isAdmin && data && data.by_caller.length > 1 && (
        <div className="mb-4">
          <TableShell>
            <Thead>
              <Th>Caller</Th>
              <Th align="right">Promises</Th>
              <Th align="right">Kept</Th>
              <Th align="right">Part</Th>
              <Th align="right">Overdue</Th>
              <Th align="right">Promised</Th>
              <Th align="right">Given</Th>
            </Thead>
            <Tbody>
              {data.by_caller.map((c) => (
                <tr key={c.name}>
                  <Td className="font-medium text-ink">{c.name}</Td>
                  <Td align="right">{number(c.count)}</Td>
                  <Td align="right">{number(c.kept)}</Td>
                  <Td align="right">{number(c.part)}</Td>
                  <Td align="right">{number(c.overdue)}</Td>
                  <Td align="right">{currency(c.promised)}</Td>
                  <Td align="right" className="font-medium text-ink">{currency(c.received)}</Td>
                </tr>
              ))}
            </Tbody>
          </TableShell>
        </div>
      )}

      <TableShell>
        <Thead>
          <Th>Donor</Th>
          <Th>Promised</Th>
          <Th>Date</Th>
          <Th>Status</Th>
          <Th align="right">Given since</Th>
          {isAdmin && <Th>Caller</Th>}
        </Thead>
        {!data ? (
          <SkeletonRows rows={5} cols={isAdmin ? 6 : 5} />
        ) : !rows.length ? (
          <tbody>
            <tr>
              <td colSpan={isAdmin ? 6 : 5}>
                <EmptyState
                  icon="heart"
                  title={show === "open" ? "No promises waiting" : "No promises yet"}
                  message="When a donor says they will give, add it in the Promise box while saving the call. It shows here."
                />
              </td>
            </tr>
          </tbody>
        ) : (
          <Tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <Td>
                  <Link href={`/leads/${r.lead_id}`} className="font-medium text-ink hover:text-brand-700">
                    {r.name || formatPhone(r.phone)}
                  </Link>
                  <div className="text-2xs text-ink-faint">{formatPhone(r.phone)}</div>
                </Td>
                <Td>
                  <span className="font-medium text-ink">{r.promised != null ? currency(r.promised) : "No amount"}</span>
                  {r.occasion && <div className="text-2xs text-ink-faint">{r.occasion}</div>}
                  <div className="text-2xs text-ink-faint">said on {shortDate(r.made_at)}</div>
                </Td>
                <Td className="text-xs text-ink-muted">{shortDate(r.due_at)}</Td>
                <Td>
                  <Badge tone={STATE[r.state].tone} dot>
                    {STATE[r.state].label}
                  </Badge>
                  {r.state === "part" && r.short_by != null && <div className="text-2xs text-ink-faint">{currency(r.short_by)} short</div>}
                  {r.do_not_call && <div className="text-2xs text-ink-faint">Do not call</div>}
                </Td>
                <Td align="right">
                  {r.gifts > 0 ? (
                    <>
                      <span className="font-medium text-ink">{currency(r.received)}</span>
                      <div className="text-2xs text-ink-faint">
                        {r.gifts} gift{r.gifts === 1 ? "" : "s"}, first {shortDate(r.first_gift_at)}
                      </div>
                    </>
                  ) : (
                    <span className="text-ink-faint">—</span>
                  )}
                </Td>
                {isAdmin && <Td className="text-xs text-ink-muted">{r.owner ?? "—"}</Td>}
              </tr>
            ))}
          </Tbody>
        )}
      </TableShell>
    </div>
  );
}
