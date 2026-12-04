"use client";

// The gate check-in for an invitation campaign, made for a phone held at the temple entrance.
// With nothing typed it lists who said Yes and has not come yet; typing a few digits of the number or part of the
// name searches everyone the campaign went to. One tap marks someone as come; a walk-in (anyone who did not say
// Yes) is added with their number. A wrong tap can be undone from the toast.

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { apiClient } from "@/lib/api";
import { number, clockTime } from "@/lib/format";
import { Alert, Badge, Button, Card, Input, SearchInput, Skeleton } from "@/components/ui";
import { toast } from "@/components/toast";
import type { CampaignPerson } from "@/components/whatsapp/campaigns";

interface Counts { coming: number; came: number; came_said_yes: number; walk_ins: number }

export default function GatePage() {
  const { id } = useParams<{ id: string }>();
  const base = `/api/wa-chat/campaigns/${encodeURIComponent(id)}`;
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<CampaignPerson[] | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [walkIn, setWalkIn] = useState<{ phone: string; name: string } | null>(null);
  const seq = useRef(0);

  const load = useCallback(
    (query: string) => {
      const mine = ++seq.current;
      const sp = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
      apiClient
        .get<{ rows: CampaignPerson[]; counts: Counts }>(`${base}/gate${sp}`)
        .then((r) => {
          if (mine !== seq.current) return;
          setRows(r.rows);
          setCounts(r.counts);
          setError("");
        })
        .catch((e) => { if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not load"); });
    },
    [base]
  );
  useEffect(() => {
    const h = setTimeout(() => load(q), q ? 250 : 0);
    return () => clearTimeout(h);
  }, [q, load]);

  const undo = async (phone: string) => {
    try {
      await apiClient.delete(`${base}/checkin/${phone}`);
      toast.info("Check-in undone");
      load(q);
    } catch (e) {
      toast.error("Could not undo", e instanceof Error ? e.message : undefined);
    }
  };

  const checkIn = async (phone: string, name?: string) => {
    setBusy(phone);
    try {
      const r = await apiClient.post<{ walk_in: boolean; already: boolean }>(`${base}/checkin`, { phone, name });
      const who = name || rows?.find((x) => x.phone === phone)?.name || phone;
      if (r.already) toast.info(`${who} was already checked in`);
      else toast(`${who} has come${r.walk_in ? " (walk-in)" : ""}`, { tone: "good", action: { label: "Undo", onClick: () => void undo(phone) } });
      setQ("");
      setWalkIn(null);
      load("");
    } catch (e) {
      toast.error("Could not check in", e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(null);
    }
  };

  const submitWalkIn = (e: FormEvent) => {
    e.preventDefault();
    if (walkIn) void checkIn(walkIn.phone.replace(/\D/g, "").slice(-10), walkIn.name.trim() || undefined);
  };

  const typedDigits = q.replace(/\D/g, "");
  const canAddTyped = typedDigits.length === 10 && rows !== null && !rows.some((r) => r.phone === typedDigits);

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <Link href={`/whatsapp-campaigns/${encodeURIComponent(id)}`} className="inline-flex items-center gap-1 text-sm font-medium text-ink-muted hover:text-ink">
        ← Campaign
      </Link>
      <h1 className="text-2xl font-bold tracking-tight text-ink">Gate check-in</h1>

      <div className="grid grid-cols-3 gap-2">
        <Counter label="Came" value={counts?.came} tone="good" />
        <Counter label="Said yes, not arrived yet" value={counts ? Math.max(0, counts.coming - counts.came_said_yes) : undefined} />
        <Counter label="Walk-ins" value={counts?.walk_ins} />
      </div>

      {error && <Alert tone="danger">{error}</Alert>}

      <SearchInput
        value={q}
        onChange={setQ}
        autoFocus
        inputMode="search"
        placeholder="Last digits of the number, or the name"
        className="[&_input]:h-14 [&_input]:text-lg"
      />

      {canAddTyped && (
        <Button block size="lg" variant="secondary" icon="userPlus" onClick={() => setWalkIn({ phone: typedDigits, name: "" })}>
          Add {typedDigits} as a walk-in
        </Button>
      )}

      {walkIn && (
        <Card>
          <form onSubmit={submitWalkIn} className="space-y-3">
            <p className="font-medium text-ink">New walk-in</p>
            <Input inputMode="numeric" placeholder="Mobile number" value={walkIn.phone} onChange={(e) => setWalkIn({ ...walkIn, phone: e.target.value })} />
            <Input placeholder="Name (optional)" value={walkIn.name} onChange={(e) => setWalkIn({ ...walkIn, name: e.target.value })} autoFocus />
            <div className="flex gap-2">
              <Button type="submit" block loading={busy !== null} disabled={walkIn.phone.replace(/\D/g, "").length < 10}>Mark as come</Button>
              <Button variant="ghost" onClick={() => setWalkIn(null)}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}

      {!walkIn && !canAddTyped && (
        <Button variant="ghost" icon="userPlus" onClick={() => setWalkIn({ phone: "", name: "" })}>Someone not on the list</Button>
      )}

      <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
        {q.trim() ? "Matches" : "Said yes, not arrived yet - then latest arrivals"}
      </p>

      {!rows ? (
        <Skeleton className="h-48" />
      ) : rows.length === 0 ? (
        <Card><p className="py-6 text-center text-sm text-ink-muted">{q.trim() ? "No one matches. Check the number, or add them as a walk-in." : "No one has said yes yet."}</p></Card>
      ) : (
        <ul className="space-y-2">
          {rows.map((p) => (
            <li key={p.phone} className="flex items-center gap-3 rounded-2xl border border-line-soft bg-surface p-3 shadow-flat">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-ink">{p.name || "No name"}</p>
                <p className="text-sm tabular-nums text-ink-muted">
                  {p.phone.slice(0, 5)} {p.phone.slice(5)}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {p.answer === "yes" && <Badge tone="good">Said yes</Badge>}
                  {p.answer === "no" && <Badge tone="danger">Said no</Badge>}
                  {p.came_at && p.walk_in && <Badge tone="info">Walk-in</Badge>}
                </div>
              </div>
              {p.came_at ? (
                <div className="flex flex-col items-end gap-1">
                  <span className="text-sm font-semibold text-good">Came {clockTime(p.came_at)}</span>
                  <button type="button" className="text-xs font-medium text-ink-muted underline" onClick={() => void undo(p.phone)}>Undo</button>
                </div>
              ) : (
                <Button size="lg" icon="check" loading={busy === p.phone} disabled={busy !== null && busy !== p.phone} onClick={() => void checkIn(p.phone)}>
                  Came
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Counter({ label, value, tone }: { label: string; value?: number; tone?: "good" }) {
  return (
    <div className="rounded-2xl border border-line-soft bg-surface p-3 text-center shadow-flat">
      <p className={`text-2xl font-bold tabular-nums ${tone === "good" ? "text-good" : "text-ink"}`}>{value === undefined ? "–" : number(value)}</p>
      <p className="text-xs text-ink-muted">{label}</p>
    </div>
  );
}
