"use client";

// Did Donor care work? Every connected Donor care call, and what the donor gave in the 14 days after it.
// "Gave after the call", not "raised by the call": it may have happened anyway, but it is the best sign there is
// (server: services/donorCare.ts careResults).

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { currency, number, shortDate } from "@/lib/format";
import {
  Alert,
  Badge,
  buttonSecondary,
  Card,
  EmptyState,
  PageHeader,
  SegmentedControl,
  SkeletonRows,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
  Toolbar,
} from "@/components/ui";

type CareList = "held" | "stopped" | "gave_once";
interface Results {
  days: number;
  window_days: number;
  totals: { calls: number; donors_called: number; donors_gave: number; amount: number; gifts: number };
  by_caller: { name: string; calls: number; donors_gave: number; amount: number }[];
  by_list: { list: CareList; calls: number; donors_gave: number; amount: number }[];
  rows: {
    call_id: string;
    person_id: string;
    name: string;
    phone: string;
    list: CareList;
    called_at: string;
    called_by_name: string | null;
    gifts: number;
    amount: number;
    first_gift_at: string | null;
  }[];
}

const LIST_NAME: Record<CareList, string> = { held: "Meta held back", stopped: "Stopped giving", gave_once: "Gave once" };
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

export default function DonorCareResultsPage() {
  const [days, setDays] = useState<"30" | "90" | "365">("30");
  const [data, setData] = useState<Results | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiClient.get<Results>(`/api/donor-care/results?days=${days}`));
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
    <div>
      <PageHeader
        eyebrow="Donors"
        title="Donor care results"
        subtitle={`What donors gave in the ${data?.window_days ?? 14} days after a Donor care call`}
        actions={
          <Link href="/donor-care" className={buttonSecondary}>
            Back to Donor care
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
            { value: "30", label: "Calls in 30 days" },
            { value: "90", label: "90 days" },
            { value: "365", label: "1 year" },
          ]}
        />
      </Toolbar>

      {t && (
        <Card className="mb-4">
          <p className="text-sm text-ink-muted">
            <span className="font-semibold text-ink">{number(t.donors_gave)}</span> of{" "}
            <span className="font-semibold text-ink">{number(t.donors_called)}</span> donors reached ({pct(t.donors_gave, t.donors_called)}) gave{" "}
            <span className="font-semibold text-ink">{currency(t.amount)}</span> in {number(t.gifts)} gift{t.gifts === 1 ? "" : "s"} after the call.
            Only calls that reached the donor count, and a gift counts for the latest call before it.
          </p>
        </Card>
      )}

      {data && data.by_caller.length > 0 && (
        <div className="mb-4 grid gap-4 md:grid-cols-2">
          <TableShell>
            <Thead>
              <Th>Caller</Th>
              <Th align="right">Reached</Th>
              <Th align="right">Gave after</Th>
              <Th align="right">Amount</Th>
            </Thead>
            <Tbody>
              {data.by_caller.map((c) => (
                <tr key={c.name}>
                  <Td className="font-medium text-ink">{c.name}</Td>
                  <Td align="right">{number(c.calls)}</Td>
                  <Td align="right">{number(c.donors_gave)} <span className="text-2xs text-ink-faint">({pct(c.donors_gave, c.calls)})</span></Td>
                  <Td align="right" className="font-medium text-ink">{currency(c.amount)}</Td>
                </tr>
              ))}
            </Tbody>
          </TableShell>
          <TableShell>
            <Thead>
              <Th>List</Th>
              <Th align="right">Reached</Th>
              <Th align="right">Gave after</Th>
              <Th align="right">Amount</Th>
            </Thead>
            <Tbody>
              {data.by_list.map((l) => (
                <tr key={l.list}>
                  <Td className="font-medium text-ink">{LIST_NAME[l.list]}</Td>
                  <Td align="right">{number(l.calls)}</Td>
                  <Td align="right">{number(l.donors_gave)} <span className="text-2xs text-ink-faint">({pct(l.donors_gave, l.calls)})</span></Td>
                  <Td align="right" className="font-medium text-ink">{currency(l.amount)}</Td>
                </tr>
              ))}
            </Tbody>
          </TableShell>
        </div>
      )}

      <TableShell>
        <Thead>
          <Th>Called</Th>
          <Th>Donor</Th>
          <Th>List</Th>
          <Th>Called by</Th>
          <Th align="right">Gave after the call</Th>
        </Thead>
        {!data ? (
          <SkeletonRows rows={5} cols={5} />
        ) : !data.rows.length ? (
          <tbody>
            <tr>
              <td colSpan={5}>
                <EmptyState icon="users" title="No gifts after calls yet" message="Donors who give within 14 days of a Donor care call appear here." />
              </td>
            </tr>
          </tbody>
        ) : (
          <Tbody>
            {data.rows.map((r) => (
              <tr key={r.call_id}>
                <Td className="text-xs text-ink-muted">{shortDate(r.called_at)}</Td>
                <Td>
                  <Link href={`/people/${r.person_id}`} className="font-medium text-ink hover:text-brand-700">
                    {r.name}
                  </Link>
                  <span className="block text-2xs tabular-nums text-ink-faint">{r.phone}</span>
                </Td>
                <Td className="text-xs text-ink-muted">{LIST_NAME[r.list]}</Td>
                <Td className="text-xs text-ink-muted">{r.called_by_name ?? "—"}</Td>
                <Td align="right">
                  <Badge tone="good">{currency(r.amount)}</Badge>
                  <span className="block text-2xs text-ink-faint">{r.first_gift_at ? shortDate(r.first_gift_at) : ""}</span>
                </Td>
              </tr>
            ))}
          </Tbody>
        )}
      </TableShell>
    </div>
  );
}
