"use client";

// One devotee, end to end, for the admin and for a devotee who administers a branch: who they are, where their phone
// is right now, when they left and came back to the temple (automatic check-in / check-out), and everything they
// added - leads with their addresses, receipts and brick records. The server holds a branch's admin to that
// branch's devotees, so a 404 here means "not yours".

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "@/lib/api";
import { clockTime, currency, dateTime, istDateKey, number, shortDate } from "@/lib/format";
import { duration, mapLink, visitSeconds } from "@/lib/devotee-team";
import { leadMarker, loadGoogleMaps, mapIdOr, type GAdvancedMarker, type GMap, type MapsApi } from "@/lib/google-maps";
import { Alert, Avatar, Badge, Card, CardHeader, EmptyState, Icon, SegmentedControl, StatTile, TableShell, Tabs, Tbody, Td, Th, Thead } from "@/components/ui";

interface Live {
  lat: number;
  lng: number;
  accuracy: number | null;
  recorded_at: string;
  received_at: string;
  metres_from_temple: number | null;
  inside: boolean | null;
}
interface VisitRow {
  id: string;
  checked_in_at: string;
  in_lat: number | null;
  in_lng: number | null;
  checked_out_at: string | null;
  returning_at: string | null;
  out_lat: number | null;
  out_lng: number | null;
  auto: boolean;
  no_return: boolean;
  people_met: number;
  donations_amount: number;
  progress: string | null;
}
interface LeadRow {
  id: string;
  name: string;
  phone: string;
  alt_phone: string | null;
  email: string | null;
  status: string;
  priority: string;
  interest: string | null;
  address_line: string | null;
  area: string | null;
  city: string | null;
  pincode: string | null;
  landmark: string | null;
  latitude: number | null;
  longitude: number | null;
  notes: string | null;
  total_donated: number;
  created_at: string;
  last_contacted_at: string | null;
}
interface ReceiptRow {
  id: string;
  donor_name: string;
  donor_mobile: string;
  seva_name: string | null;
  amount: number;
  payment_mode: string;
  receipt_number: string | null;
  paid_on: string | null;
  created_at: string;
}
interface BrickRow {
  ref: string;
  donor_name: string | null;
  honoree_name: string | null;
  phone: string | null;
  amount: number;
  receipt_number: string | null;
  kind: string;
  status: string;
  created_at: string;
}
interface ActivityRow {
  id: string;
  lead_id: string;
  lead_name: string;
  lead_phone: string;
  channel: string | null;
  outcome: string | null;
  note: string | null;
  amount: number | null;
  created_at: string;
}
interface Detail {
  devotee: {
    id: string;
    name: string;
    phone: string;
    code: string | null;
    email: string | null;
    branch: string;
    branch_name: string;
    active: boolean;
    manages_branch: string | null;
    created_at: string;
    has_signed_in: boolean;
  };
  temple: { lat: number | null; lng: number | null; radius_m: number };
  live: Live | null;
  checked_in: boolean;
  last_seen_at: string | null;
  app_version: string | null;
  visits: VisitRow[];
  leads: LeadRow[];
  receipts: ReceiptRow[];
  bricks: BrickRow[];
  activities: ActivityRow[];
  maps_key: string | null;
  map_id: string | null;
}

const KIND: Record<string, string> = { brick: "Brick seva", square: "Square foot seva", mandir: "Mandir nirmana seva" };
const BRICK_STATUS: Record<string, string> = { to_print: "To print", needs_reprint: "Reprint", in_review: "Waiting approval", sent: "Sent" };
/** A phone that has said nothing for this long is not reporting (switched off, no signal, location off). */
const STALE_MS = 30 * 60 * 1000;

function ago(iso: string, now: number): string {
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m ago` : `${Math.floor(h / 24)}d ago`;
}

const addressOf = (l: LeadRow) => [l.address_line, l.landmark, l.area, l.city, l.pincode].filter(Boolean).join(", ");

/** The devotee's phone (and the temple) on a map. Markers move as new points arrive; the map is not re-made. */
function LiveMap({ mapsKey, mapId, live, name, temple }: { mapsKey: string; mapId: string | null; live: Live; name: string; temple: Detail["temple"] }) {
  const el = useRef<HTMLDivElement>(null);
  const [maps, setMaps] = useState<MapsApi | null>(null);
  const [error, setError] = useState<string | null>(null);
  const map = useRef<GMap | null>(null);
  const me = useRef<GAdvancedMarker | null>(null);
  const home = useRef<GAdvancedMarker | null>(null);
  const framed = useRef(false);

  useEffect(() => {
    let on = true;
    loadGoogleMaps(mapsKey)
      .then((m) => on && setMaps(m))
      .catch((e: Error) => on && setError(e.message));
    return () => {
      on = false;
    };
  }, [mapsKey]);

  useEffect(() => {
    if (!maps || !el.current || map.current) return;
    map.current = new maps.Map(el.current, {
      center: { lat: live.lat, lng: live.lng },
      zoom: 16,
      mapId: mapIdOr(mapId),
      streetViewControl: false,
      mapTypeControl: false,
      clickableIcons: false,
    });
  }, [maps, mapId, live.lat, live.lng]);

  useEffect(() => {
    const m = map.current;
    if (!maps || !m) return;
    const pos = { lat: live.lat, lng: live.lng };
    if (me.current) me.current.position = pos;
    else me.current = new maps.marker.AdvancedMarkerElement({ map: m, position: pos, title: name, content: leadMarker(name, "#2563eb"), zIndex: 10 });
    if (temple.lat != null && temple.lng != null && !home.current) {
      const dot = document.createElement("div");
      dot.style.cssText = "width:18px;height:18px;border-radius:50%;background:#2b6e2f;border:3px solid #fff;box-shadow:0 0 0 2px rgba(43,110,47,.4)";
      home.current = new maps.marker.AdvancedMarkerElement({ map: m, position: { lat: temple.lat, lng: temple.lng }, title: "Temple", content: dot });
    }
    // Frame the devotee and the temple together the first time; afterwards leave the view where the admin put it.
    if (!framed.current) {
      framed.current = true;
      if (temple.lat != null && temple.lng != null && live.metres_from_temple != null && live.metres_from_temple > 60) {
        const b = new maps.LatLngBounds();
        b.extend(pos);
        b.extend({ lat: temple.lat, lng: temple.lng });
        m.fitBounds(b, 60);
      } else m.setCenter(pos);
    }
  }, [maps, live, name, temple.lat, temple.lng]);

  if (error) return <div className="grid h-72 place-items-center rounded-card border border-line-soft bg-sunken p-6 text-center text-sm text-ink-muted">{error}</div>;
  return <div ref={el} className="h-72 overflow-hidden rounded-card border border-line-soft bg-sunken sm:h-96" role="region" aria-label={`Where ${name} is now`} />;
}

/** A trip still "open" after this long is not a real trip: the phone stopped reporting (off, no signal, app closed). */
const STALE_TRIP_MS = 16 * 3600 * 1000;
type TripView = { text: string; tone: "good" | "info" | "warn" | "neutral"; away: string };
function tripView(v: VisitRow, now: number): TripView {
  if (v.no_return) return { text: "Did not come back", tone: "neutral", away: "-" };
  if (v.checked_out_at) return { text: `Back at ${clockTime(v.checked_out_at)}`, tone: "good", away: duration(visitSeconds(v, now)) };
  if (now - new Date(v.checked_in_at).getTime() > STALE_TRIP_MS) return { text: "No return recorded (phone stopped reporting)", tone: "warn", away: "-" };
  if (v.returning_at) return { text: `Back near the temple ${clockTime(v.returning_at)}, confirming`, tone: "info", away: duration(visitSeconds(v, now)) };
  return { text: "Out now", tone: "good", away: duration(visitSeconds(v, now)) };
}
/** Live location arrives from app 1.2.0 onwards; say plainly what is missing so the admin knows what to ask the devotee. */
function locationWhy(d: Detail): string {
  const v = d.app_version;
  const [maj = 0, min = 0] = (v ?? "").split(".").map((x) => parseInt(x, 10) || 0);
  if (!d.devotee.has_signed_in && !v) return "This devotee has not linked the DRM app yet. Ask them to install it and sign in.";
  if (!v) return "No phone is linked to this devotee. Ask them to install the DRM app and sign in.";
  if (maj < 1 || (maj === 1 && min < 2)) return `Their DRM app is an old version (${v}) that cannot share location. Ask them to install the latest DRM app (1.2.0 or newer), sign in again, and allow location all the time.`;
  return "The app is up to date, but no location has arrived yet. Ask them to open the DRM app once and allow location all the time.";
}
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

const waLink = (phone: string) => `https://wa.me/91${phone.replace(/\D/g, "").slice(-10)}`;
const dayLabel = (key: string) => new Date(`${key}T12:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** Every day the devotee did something, newest first: trips out and back, the leads added that day (with number and
 *  place), follow-ups, receipts and brick records. */
function DayByDay({ d, now }: { d: Detail; now: number }) {
  const [range, setRange] = useState<"7" | "30" | "all">("30");
  type Day = { visits: VisitRow[]; leads: LeadRow[]; acts: ActivityRow[]; receipts: ReceiptRow[]; bricks: BrickRow[] };
  const days = new Map<string, Day>();
  const day = (iso: string | null) => {
    const k = istDateKey(iso);
    if (!k) return null;
    let x = days.get(k);
    if (!x) days.set(k, (x = { visits: [], leads: [], acts: [], receipts: [], bricks: [] }));
    return x;
  };
  d.visits.forEach((v) => day(v.checked_in_at)?.visits.push(v));
  d.leads.forEach((l) => day(l.created_at)?.leads.push(l));
  d.activities.forEach((a) => day(a.created_at)?.acts.push(a));
  d.receipts.forEach((r) => day(r.paid_on ?? r.created_at)?.receipts.push(r));
  d.bricks.forEach((b) => day(b.created_at)?.bricks.push(b));
  const cutoff = range === "all" ? "" : istDateKey(now - (Number(range) - 1) * 86400000);
  const keys = [...days.keys()].filter((k) => !cutoff || k >= cutoff).sort().reverse();

  return (
    <div className="space-y-3">
      <SegmentedControl
        value={range}
        onChange={(v) => setRange(v)}
        options={[
          { value: "7", label: "7 days" },
          { value: "30", label: "30 days" },
          { value: "all", label: "All" },
        ]}
      />
      {keys.length === 0 && (
        <Card>
          <EmptyState icon="calendar" title="Nothing in this period" message="Each day the devotee goes out, adds a lead or raises a receipt will show here." />
        </Card>
      )}
      {keys.map((k) => {
        const x = days.get(k)!;
        return (
          <Card key={k}>
            <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <h3 className="text-base font-semibold text-ink">{dayLabel(k)}</h3>
              <p className="text-sm text-ink-muted">
                {[
                  x.visits.length ? `Went out ${plural(x.visits.length, "time")}` : "",
                  x.leads.length ? `Added ${plural(x.leads.length, "new lead")}` : "",
                  x.acts.length ? `${plural(x.acts.length, "follow-up")} done` : "",
                  x.receipts.length ? `${plural(x.receipts.length, "receipt")} (${currency(x.receipts.reduce((t, r) => t + r.amount, 0))})` : "",
                  x.bricks.length ? plural(x.bricks.length, "brick record") : "",
                ].filter(Boolean).join(" · ")}
              </p>
            </div>

            {x.visits.length > 0 && (
              <div className="mb-3">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">Trips outside the temple</p>
                <ul className="space-y-1.5 text-sm">
                  {x.visits
                    .slice()
                    .sort((a, b) => a.checked_in_at.localeCompare(b.checked_in_at))
                    .map((v) => {
                      const t = tripView(v, now);
                      return (
                        <li key={v.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                          <span className="tabular-nums">Left at <span className="font-medium text-ink">{clockTime(v.checked_in_at)}</span></span>
                          <Badge tone={t.tone}>{t.text}</Badge>
                          {t.away !== "-" && <span className="text-ink-muted">{t.away} away</span>}
                          {mapLink(v.in_lat, v.in_lng) && (
                            <a href={mapLink(v.in_lat, v.in_lng)!} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-brand-700 hover:underline">
                              <Icon name="mapPin" size={13} /> Where they left
                            </a>
                          )}
                          {v.checked_out_at && !v.no_return && mapLink(v.out_lat, v.out_lng) && (
                            <a href={mapLink(v.out_lat, v.out_lng)!} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-brand-700 hover:underline">
                              <Icon name="mapPin" size={13} /> Where they came back
                            </a>
                          )}
                        </li>
                      );
                    })}
                </ul>
              </div>
            )}

            {x.leads.length > 0 && (
              <div className="mb-3">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">New leads added ({x.leads.length})</p>
                <ul className="divide-y divide-line-soft text-sm">
                  {x.leads.map((l) => (
                    <li key={l.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 py-1.5">
                      <span className="min-w-40 font-medium text-ink">{l.name}</span>
                      <a href={waLink(l.phone)} target="_blank" rel="noreferrer" className="tabular-nums text-brand-700 hover:underline" title="Open WhatsApp">
                        {l.phone}
                      </a>
                      <span className="min-w-0 flex-1 text-ink-muted [overflow-wrap:anywhere]">{addressOf(l) || "No address"}</span>
                      {mapLink(l.latitude, l.longitude) && (
                        <a href={mapLink(l.latitude, l.longitude)!} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-brand-700 hover:underline">
                          <Icon name="mapPin" size={13} /> Location
                        </a>
                      )}
                      <Badge tone="neutral">{l.status.replace(/_/g, " ")}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {x.acts.length > 0 && (
              <div className="mb-3">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">Follow-ups done ({x.acts.length})</p>
                <ul className="space-y-1 text-sm">
                  {x.acts.map((a) => (
                    <li key={a.id}>
                      <span className="tabular-nums text-ink-muted">{clockTime(a.created_at)}</span>{" "}
                      <span className="font-medium text-ink">{a.lead_name}</span>
                      {a.channel ? ` · ${a.channel}` : ""}
                      {a.outcome ? ` · ${a.outcome.replace(/_/g, " ")}` : ""}
                      {a.amount ? ` · ${currency(a.amount)}` : ""}
                      {a.note ? <span className="text-ink-muted"> - {a.note}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {(x.receipts.length > 0 || x.bricks.length > 0) && (
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">Receipts and brick records</p>
                <ul className="space-y-1 text-sm">
                  {x.receipts.map((r) => (
                    <li key={r.id}>
                      Receipt {r.receipt_number || ""} · <span className="font-medium text-ink">{r.donor_name}</span> · {r.donor_mobile} · {currency(r.amount)}
                      {r.seva_name ? ` · ${r.seva_name}` : ""}
                    </li>
                  ))}
                  {x.bricks.map((b) => (
                    <li key={b.ref}>
                      Brick · <span className="font-medium text-ink">{b.donor_name || "-"}</span> · {b.phone || "-"} · {currency(b.amount)}
                      {b.honoree_name ? ` · ${b.honoree_name}` : ""} · {BRICK_STATUS[b.status] ?? b.status}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Card>
        );
      })}
    </div>
  );
}

export default function DevoteeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState("days");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let on = true;
    apiClient
      .get<Detail>(`/api/devotee-team/devotees/${id}/detail`)
      .then((r) => on && setD(r))
      .catch((e: Error) => on && setError(e.message));
    return () => {
      on = false;
    };
  }, [id]);

  // Live: ask for the latest point every 20 seconds while the page is open and showing.
  const refresh = useCallback(async () => {
    try {
      const r = await apiClient.get<{ live: Live | null; checked_in: boolean }>(`/api/devotee-team/devotees/${id}/location`);
      setD((x) => (x ? { ...x, live: r.live, checked_in: r.checked_in } : x));
    } catch {
      /* the next tick tries again */
    }
    setNow(Date.now());
  }, [id]);
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 20000);
    return () => clearInterval(t);
  }, [refresh]);

  if (error) {
    return (
      <div className="space-y-3">
        <Link href="/devotee-team" className="text-sm font-medium text-brand-700 hover:underline">← Devotee team</Link>
        <Alert tone="danger">{error}</Alert>
      </div>
    );
  }
  if (!d) return <div className="h-40 animate-pulse rounded-card bg-sunken" />;

  const p = d.devotee;
  const stale = d.live ? now - new Date(d.live.recorded_at).getTime() > STALE_MS : false;
  const receiptTotal = d.receipts.reduce((s, r) => s + r.amount, 0);
  const brickTotal = d.bricks.reduce((s, r) => s + r.amount, 0);
  const openVisit = d.visits.find((v) => !v.checked_out_at);

  return (
    <div className="space-y-5">
      <Link href="/devotee-team" className="inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline">
        ← Devotee team
      </Link>

      <div className="flex flex-wrap items-center gap-3">
        <Avatar name={p.name} />
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-ink">{p.name}</h1>
          <p className="text-sm text-ink-muted tabular-nums">
            {p.phone}
            {p.code ? ` · ${p.code}` : ""}
            {p.email ? ` · ${p.email}` : ""}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Badge tone="brand">{p.branch_name}</Badge>
          {!p.active && <Badge tone="warn">Switched off</Badge>}
          {p.manages_branch && <Badge tone="info" icon="shield">Branch admin</Badge>}
          {openVisit ? (
            <Badge tone="good" dot>{openVisit.auto ? "Out of the temple" : "Checked in"}</Badge>
          ) : (
            <Badge tone="neutral">Not out</Badge>
          )}
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title="Live location"
            subtitle={d.live ? `Updated ${ago(d.live.recorded_at, now)} · ${dateTime(d.live.recorded_at)}` : "Shown once the devotee's DRM app has reported it"}
            icon="mapPin"
          />
          {d.live ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {d.live.inside === true && <Badge tone="good" dot>Inside the temple circle</Badge>}
                {d.live.inside === false && <Badge tone="warn" dot>Outside the temple circle</Badge>}
                {d.live.metres_from_temple != null && (
                  <span className="text-sm text-ink-muted">
                    {d.live.metres_from_temple >= 1000 ? `${(d.live.metres_from_temple / 1000).toFixed(1)} km` : `${d.live.metres_from_temple} m`} from the temple
                  </span>
                )}
                {d.live.accuracy != null && <span className="text-xs text-ink-faint">accurate to about {Math.round(d.live.accuracy)} m</span>}
                {stale && <Badge tone="danger">Not reporting - phone off, no signal or location off</Badge>}
                <a href={mapLink(d.live.lat, d.live.lng) ?? "#"} target="_blank" rel="noreferrer" className="ml-auto text-sm font-medium text-brand-700 hover:underline">
                  Open in Google Maps
                </a>
              </div>
              {d.maps_key ? <LiveMap mapsKey={d.maps_key} mapId={d.map_id} live={d.live} name={p.name} temple={d.temple} /> : null}
            </div>
          ) : (
            <EmptyState icon="mapPin" title="No location yet" message={locationWhy(d)} />
          )}
        </Card>

        <Card>
          <CardHeader title="Details" icon="user" />
          <dl className="space-y-2.5 text-sm">
            {(
              [
                ["Name", p.name],
                ["WhatsApp", p.phone],
                ["Code", p.code],
                ["Email", p.email],
                ["Branch", p.branch_name],
                ["Added to DRM", shortDate(p.created_at)],
                ["Signed in", p.has_signed_in ? "Yes" : "Never"],
                ["App last synced", d.last_seen_at ? ago(d.last_seen_at, now) : "App not linked"],
                ["Temple circle", d.temple.lat != null ? `${d.temple.radius_m} m` : "Not set for this branch"],
              ] as [string, string | null][]
            ).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-ink-muted">{k}</dt>
                <dd className="text-right font-medium text-ink">{v || "-"}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatTile label="Trips out" value={number(d.visits.length)} sub="Left and came back" icon="mapPin" />
        <StatTile label="Leads added" value={number(d.leads.length)} icon="users" />
        <StatTile label="Receipts raised" value={currency(receiptTotal)} sub={`${number(d.receipts.length)} receipts`} icon="receipt" />
        <StatTile label="Brick records" value={number(d.bricks.length)} sub={currency(brickTotal)} icon="box" />
        <StatTile label="Follow-ups" value={number(d.activities.length)} sub="Calls, WhatsApp, visits" icon="phone" />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { key: "days", label: "Day by day", icon: "calendar" as const },
          { key: "visits", label: `Trips (${d.visits.length})`, icon: "mapPin" as const },
          { key: "leads", label: `Leads (${d.leads.length})`, icon: "users" as const },
          { key: "receipts", label: `Receipts (${d.receipts.length})`, icon: "receipt" as const },
          { key: "bricks", label: `Bricks (${d.bricks.length})`, icon: "box" as const },
        ]}
      />

      {tab === "days" && <DayByDay d={d} now={now} />}

      {tab === "visits" && (
        <Card padded={false} className="overflow-hidden">
          <TableShell>
            <Thead>
              <Th>Date</Th>
              <Th>Left the temple</Th>
              <Th>Came back</Th>
              <Th align="right">Time away</Th>
              <Th align="right">People met</Th>
              <Th align="right">Collected</Th>
              <Th>Map</Th>
            </Thead>
            <Tbody>
              {d.visits.length === 0 ? (
                <tr>
                  <Td colSpan={7}>
                    <EmptyState icon="mapPin" title="No trips yet" message="Each time the devotee goes out of the temple and returns, it is recorded here automatically." />
                  </Td>
                </tr>
              ) : (
                d.visits.map((v) => (
                  <tr key={v.id}>
                    <Td className="whitespace-nowrap">
                      {shortDate(v.checked_in_at)} {v.auto && <Badge tone="brand">Auto</Badge>}
                    </Td>
                    <Td className="whitespace-nowrap tabular-nums">{clockTime(v.checked_in_at)}</Td>
                    <Td className="whitespace-nowrap tabular-nums">
                      {(() => { const t = tripView(v, now); return v.checked_out_at && !v.no_return ? clockTime(v.checked_out_at) : <Badge tone={t.tone} dot>{t.text}</Badge>; })()}
                    </Td>
                    <Td align="right" className="whitespace-nowrap tabular-nums">{tripView(v, now).away}</Td>
                    <Td align="right" className="tabular-nums">{number(v.people_met)}</Td>
                    <Td align="right" className="tabular-nums">{currency(v.donations_amount)}</Td>
                    <Td>
                      <span className="flex flex-wrap gap-x-3">
                        {mapLink(v.in_lat, v.in_lng) && (
                          <a href={mapLink(v.in_lat, v.in_lng)!} target="_blank" rel="noreferrer" className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
                            <Icon name="mapPin" size={13} /> Where they left
                          </a>
                        )}
                        {v.checked_out_at && !v.no_return && mapLink(v.out_lat, v.out_lng) && (
                          <a href={mapLink(v.out_lat, v.out_lng)!} target="_blank" rel="noreferrer" className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
                            <Icon name="mapPin" size={13} /> Where they came back
                          </a>
                        )}
                      </span>
                    </Td>
                  </tr>
                ))
              )}
            </Tbody>
          </TableShell>
        </Card>
      )}

      {tab === "leads" && (
        <Card padded={false} className="overflow-hidden">
          <TableShell>
            <Thead>
              <Th>Lead</Th>
              <Th>Phone</Th>
              <Th>Address</Th>
              <Th>Status</Th>
              <Th align="right">Donated</Th>
              <Th>Added</Th>
            </Thead>
            <Tbody>
              {d.leads.length === 0 ? (
                <tr>
                  <Td colSpan={6}>
                    <EmptyState icon="users" title="No leads" message="Leads this devotee adds appear here with their address." />
                  </Td>
                </tr>
              ) : (
                d.leads.map((l) => (
                  <tr key={l.id}>
                    <Td className="font-medium text-ink">{l.name}</Td>
                    <Td className="tabular-nums">
                      <a href={waLink(l.phone)} target="_blank" rel="noreferrer" className="text-brand-700 hover:underline">{l.phone}</a>
                      {l.alt_phone ? <span className="block text-xs text-ink-muted">{l.alt_phone}</span> : null}
                    </Td>
                    <Td className="max-w-sm [overflow-wrap:anywhere]">
                      {addressOf(l) || <span className="text-ink-faint">-</span>}
                      {mapLink(l.latitude, l.longitude) && (
                        <a href={mapLink(l.latitude, l.longitude)!} target="_blank" rel="noreferrer" className="ml-2 text-[0.8125rem] font-medium text-brand-700 hover:underline">
                          Map
                        </a>
                      )}
                    </Td>
                    <Td>
                      <Badge tone="neutral">{l.status.replace(/_/g, " ")}</Badge>
                    </Td>
                    <Td align="right" className="tabular-nums">{l.total_donated ? currency(l.total_donated) : "-"}</Td>
                    <Td className="whitespace-nowrap">{shortDate(l.created_at)}</Td>
                  </tr>
                ))
              )}
            </Tbody>
          </TableShell>
        </Card>
      )}

      {tab === "receipts" && (
        <Card padded={false} className="overflow-hidden">
          <TableShell>
            <Thead>
              <Th>Donor</Th>
              <Th>Phone</Th>
              <Th>Seva</Th>
              <Th align="right">Amount</Th>
              <Th>Mode</Th>
              <Th>Receipt no.</Th>
              <Th>Date</Th>
            </Thead>
            <Tbody>
              {d.receipts.length === 0 ? (
                <tr>
                  <Td colSpan={7}>
                    <EmptyState icon="receipt" title="No receipts" message="Receipts this devotee raises appear here." />
                  </Td>
                </tr>
              ) : (
                d.receipts.map((r) => (
                  <tr key={r.id}>
                    <Td className="font-medium text-ink">{r.donor_name}</Td>
                    <Td className="tabular-nums">{r.donor_mobile}</Td>
                    <Td>{r.seva_name || "-"}</Td>
                    <Td align="right" className="tabular-nums">{currency(r.amount)}</Td>
                    <Td>{r.payment_mode}</Td>
                    <Td>{r.receipt_number || "-"}</Td>
                    <Td className="whitespace-nowrap">{shortDate(r.paid_on ?? r.created_at)}</Td>
                  </tr>
                ))
              )}
            </Tbody>
          </TableShell>
        </Card>
      )}

      {tab === "bricks" && (
        <Card padded={false} className="overflow-hidden">
          <TableShell>
            <Thead>
              <Th>Donor</Th>
              <Th>Phone</Th>
              <Th>Name to print</Th>
              <Th>Seva</Th>
              <Th align="right">Amount</Th>
              <Th>Receipt no.</Th>
              <Th>Status</Th>
              <Th>Added</Th>
            </Thead>
            <Tbody>
              {d.bricks.length === 0 ? (
                <tr>
                  <Td colSpan={8}>
                    <EmptyState icon="box" title="No brick records" message="Brick records this devotee adds appear here." />
                  </Td>
                </tr>
              ) : (
                d.bricks.map((b) => (
                  <tr key={b.ref}>
                    <Td className="font-medium text-ink">{b.donor_name || "-"}</Td>
                    <Td className="tabular-nums">{b.phone || "-"}</Td>
                    <Td>{b.honoree_name || "-"}</Td>
                    <Td>{KIND[b.kind] ?? b.kind}</Td>
                    <Td align="right" className="tabular-nums">{currency(b.amount)}</Td>
                    <Td>{b.receipt_number || "-"}</Td>
                    <Td>
                      <Badge tone="neutral">{BRICK_STATUS[b.status] ?? b.status}</Badge>
                    </Td>
                    <Td className="whitespace-nowrap">{shortDate(b.created_at)}</Td>
                  </tr>
                ))
              )}
            </Tbody>
          </TableShell>
        </Card>
      )}
    </div>
  );
}
