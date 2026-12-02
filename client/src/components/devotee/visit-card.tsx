"use client";

// Check in / check out, on the devotee's home screen.
//
// Check in saves where the phone is and when. Check out saves where it is then, and asks what the day
// brought: how many people they met, what they collected, and a line on how it went. The branch admin
// reads these. The phone's location is required both times - that is what makes it a check-in.

import { useCallback, useEffect, useState } from "react";
import { apiClient } from "@/lib/api";
import { clockTime, currency, number, relativeDate } from "@/lib/format";
import { duration, mapLink, visitSeconds, whereAmI, type Visit } from "@/lib/devotee-team";
import { askForPermissions, useGeofence } from "@/lib/auto-visits";
import { inApp } from "@/lib/phone-app";
import { useDevotee } from "@/lib/devotee-context";
import { Alert, Badge, Button, Card, Field, Input, LinkButton, Modal, Skeleton, Textarea } from "@/components/ui";
import { Icon } from "@/components/icons";
import { toast } from "@/components/toast";

interface Today {
  visits: number;
  people_met: number;
  donations_amount: number;
  seconds: number;
}

interface State {
  open: Visit | null;
  today: Today;
  recent: Visit[];
  branch: string;
}

export function VisitCard() {
  const { config } = useDevotee();
  const showBricks = config?.features?.bricks !== false;
  const geofence = useGeofence();
  const [details, setDetails] = useState<Visit | null>(null);
  const [s, setS] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  // Ticks every half minute so "2h 05m so far" keeps up without a refetch.
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    try {
      setS(await apiClient.get<State>("/api/devotee/visits"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your visits.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, []);

  async function checkIn() {
    setError(null);
    setBusy(true);
    try {
      const here = await whereAmI();
      await apiClient.post("/api/devotee/visits/check-in", here);
      toast("Checked in");
      await load();
    } catch (e) {
      const why = e instanceof Error ? e.message : "Could not check in. Try again.";
      // In the app a blocked location is fixed by turning it on, so the popup says how instead of an error.
      if (inApp() && /location/i.test(why)) askForPermissions();
      else setError(why);
    } finally {
      setBusy(false);
    }
  }

  if (!s) {
    return error ? <Alert tone="danger">{error}</Alert> : <Skeleton className="h-36 w-full" />;
  }

  const open = s.open;
  const t = s.today;

  return (
    <section aria-label="Check in" className="space-y-3">
      <Card padded={false} className={`overflow-hidden ${open ? "ring-1 ring-brand-300" : ""}`}>
        <div className={`flex items-center gap-3 px-4 pt-4 ${open ? "" : "pb-0"}`}>
          <span className={`grid h-11 w-11 flex-none place-items-center rounded-full ${open ? "bg-brand-600 text-white" : "bg-neutral-100 text-ink-muted"}`}>
            <Icon name="mapPin" size={22} weight="fill" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[1.0625rem] font-semibold leading-snug text-ink">{open ? (open.auto ? "You are out of the temple" : "You are checked in") : "Start your visit"}</p>
            <p className="text-[0.8125rem] text-ink-muted">
              {open
                ? `Since ${clockTime(open.checked_in_at)} · ${duration(visitSeconds(open, now))} so far`
                : "Your location is saved when you check in."}
            </p>
          </div>
          {open && <Badge tone="good">Live</Badge>}
        </div>

        {error && (
          <div className="px-4 pt-3">
            <Alert tone="danger">{error}</Alert>
          </div>
        )}

        {geofence?.enabled && (
          <p className="mx-4 mt-3 rounded-control bg-sunken px-3 py-2 text-[0.8125rem] text-ink-muted">
            Automatic visits: leaving the temple starts a visit and coming back ends it. Trips under {geofence.min_minutes} minutes are ignored.
          </p>
        )}

        {/* One full-width button each on a phone; side by side from a tablet up, never stretched across a wide card. */}
        <div className={`grid gap-2 p-4 ${showBricks ? "sm:grid-cols-2" : ""}`}>
          {open ? (
            <Button size="lg" className="w-full" icon="logout" loading={busy} onClick={() => setCheckingOut(true)}>
              Check out
            </Button>
          ) : (
            <Button size="lg" className="w-full" icon="locate" loading={busy} onClick={() => void checkIn()}>
              Check in
            </Button>
          )}
          {showBricks && (
            <LinkButton href="/seva-wall/devotee" variant="secondary" icon="box" size="lg" className="w-full">
              Add brick request
            </LinkButton>
          )}
        </div>

        <div className="grid grid-cols-3 divide-x divide-line-soft border-t border-line-soft bg-sunken/50 text-center">
          <div className="px-2 py-2.5">
            <p className="text-[1.0625rem] font-semibold tabular-nums text-ink">{duration(t.seconds)}</p>
            <p className="text-xs text-ink-muted lg:text-[0.8125rem]">Out today</p>
          </div>
          <div className="px-2 py-2.5">
            <p className="text-[1.0625rem] font-semibold tabular-nums text-ink">{number(t.people_met)}</p>
            <p className="text-xs text-ink-muted lg:text-[0.8125rem]">People met</p>
          </div>
          <div className="px-2 py-2.5">
            <p className="text-[1.0625rem] font-semibold tabular-nums text-ink">{currency(t.donations_amount)}</p>
            <p className="text-xs text-ink-muted lg:text-[0.8125rem]">Collected</p>
          </div>
        </div>
      </Card>

      {s.recent.filter((v) => v.checked_out_at).length > 0 && (
        <div>
          <h2 className="mb-1.5 px-1 text-[1.0625rem] font-semibold tracking-tight text-ink">Your recent visits</h2>
          <Card padded={false} className="overflow-hidden">
            <ul className="divide-y divide-line-soft">
              {s.recent
                .filter((v) => v.checked_out_at)
                .slice(0, 5)
                .map((v) => (
                  <li key={v.id} className="px-4 py-3">
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="text-[0.9375rem] font-semibold text-ink">
                        {relativeDate(v.checked_in_at)} · {clockTime(v.checked_in_at)}–{clockTime(v.checked_out_at)}
                      </p>
                      <p className="flex-none text-[0.8125rem] tabular-nums text-ink-muted">{duration(visitSeconds(v))}</p>
                    </div>
                    <p className="mt-0.5 text-[0.8125rem] text-ink-muted">
                      {number(v.people_met)} people met · {currency(v.donations_amount)} collected
                      {mapLink(v.in_lat, v.in_lng) && (
                        <>
                          {" · "}
                          <a href={mapLink(v.in_lat, v.in_lng)!} target="_blank" rel="noreferrer" className="font-medium text-brand-700 hover:underline">
                            Where
                          </a>
                        </>
                      )}
                    </p>
                    {v.progress && <p className="mt-1 text-[0.8125rem] text-ink-soft [overflow-wrap:anywhere]">{v.progress}</p>}
                    {v.auto && !v.no_return && !v.progress && v.people_met === 0 && v.donations_amount === 0 && (
                      <button type="button" onClick={() => setDetails(v)} className="mt-1 text-[0.8125rem] font-semibold text-brand-700 hover:underline">
                        Add what happened
                      </button>
                    )}
                  </li>
                ))}
            </ul>
          </Card>
        </div>
      )}

      {details && (
        <DetailsSheet
          visit={details}
          onClose={() => setDetails(null)}
          onDone={async () => {
            setDetails(null);
            await load();
          }}
        />
      )}

      {checkingOut && open && (
        <CheckOutSheet
          visit={open}
          onClose={() => setCheckingOut(false)}
          onDone={async () => {
            setCheckingOut(false);
            await load();
          }}
        />
      )}
    </section>
  );
}

function CheckOutSheet({ visit, onClose, onDone }: { visit: Visit; onClose: () => void; onDone: () => void | Promise<void> }) {
  const [met, setMet] = useState("");
  const [money, setMoney] = useState("");
  const [progress, setProgress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    setBusy(true);
    try {
      const here = await whereAmI();
      await apiClient.post("/api/devotee/visits/check-out", {
        ...here,
        people_met: met.trim() === "" ? 0 : Number(met),
        donations_amount: money.trim() === "" ? 0 : Number(money),
        progress,
      });
      toast("Checked out. Thank you!");
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not check out. Try again.");
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Check out"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Not yet
          </Button>
          <Button loading={busy} onClick={() => void submit()}>
            Check out
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <p className="text-[0.8125rem] text-ink-muted">
          Visit since {clockTime(visit.checked_in_at)} · {duration(visitSeconds(visit))}. Your location is saved when you check out.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="People you met" htmlFor="v-met">
            <Input id="v-met" value={met} inputMode="numeric" placeholder="0" className="tabular-nums" onChange={(e) => setMet(e.target.value.replace(/\D/g, "").slice(0, 4))} />
          </Field>
          <Field label="Donations collected (₹)" htmlFor="v-money">
            <Input id="v-money" value={money} inputMode="decimal" placeholder="0" className="tabular-nums" onChange={(e) => setMoney(e.target.value.replace(/[^\d.]/g, "").slice(0, 10))} />
          </Field>
        </div>
        <Field label="How did it go? (optional)" htmlFor="v-progress">
          <Textarea id="v-progress" rows={3} value={progress} placeholder="Who you met, what was promised, what needs a follow-up" onChange={(e) => setProgress(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

/** What an automatic visit brought, added afterwards: the visit already ended by itself. */
function DetailsSheet({ visit, onClose, onDone }: { visit: Visit; onClose: () => void; onDone: () => void | Promise<void> }) {
  const [met, setMet] = useState("");
  const [money, setMoney] = useState("");
  const [progress, setProgress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    setBusy(true);
    try {
      await apiClient.patch(`/api/devotee/visits/${visit.id}/details`, {
        people_met: met.trim() === "" ? 0 : Number(met),
        donations_amount: money.trim() === "" ? 0 : Number(money),
        progress,
      });
      toast("Saved. Thank you!");
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
      setBusy(false);
    }
  }

  return (
    <Modal
      title="What happened on this visit?"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Not now
          </Button>
          <Button loading={busy} onClick={() => void submit()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <p className="text-[0.8125rem] text-ink-muted">
          {relativeDate(visit.checked_in_at)} · {clockTime(visit.checked_in_at)}–{clockTime(visit.checked_out_at)} · {duration(visitSeconds(visit))}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="People you met" htmlFor="d-met">
            <Input id="d-met" value={met} inputMode="numeric" placeholder="0" className="tabular-nums" onChange={(e) => setMet(e.target.value.replace(/\D/g, "").slice(0, 4))} />
          </Field>
          <Field label="Donations collected (₹)" htmlFor="d-money">
            <Input id="d-money" value={money} inputMode="decimal" placeholder="0" className="tabular-nums" onChange={(e) => setMoney(e.target.value.replace(/[^\d.]/g, "").slice(0, 10))} />
          </Field>
        </div>
        <Field label="How did it go? (optional)" htmlFor="d-progress">
          <Textarea id="d-progress" rows={3} value={progress} placeholder="Who you met, what was promised, what needs a follow-up" onChange={(e) => setProgress(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
