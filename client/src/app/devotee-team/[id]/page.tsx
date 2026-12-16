"use client";

// One devotee, end to end, for the admin and for a devotee who administers a branch: who they are, where their phone
// is right now, when they left and came back to the temple (automatic check-in / check-out), and everything they
// added - leads with their addresses, receipts and brick records. The server holds a branch's admin to that
// branch's devotees, so a 404 here means "not yours".

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "@/lib/api";
import { clockTime, currency, dateTime, number, shortDate } from "@/lib/format";
import { duration, mapLink, visitSeconds } from "@/lib/devotee-team";
import { leadMarker, loadGoogleMaps, mapIdOr, type GAdvancedMarker, type GMap, type MapsApi } from "@/lib/google-maps";
import { Alert, Avatar, Badge, Card, CardHeader, EmptyState, Icon, StatTile, TableShell, Tabs, Tbody, Td, Th, Thead } from "@/components/ui";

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
  visits: VisitRow[];
  leads: LeadRow[];
  receipts: ReceiptRow[];
  bricks: BrickRow[];
  calls: { n: number; seconds: number };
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

export default function DevoteeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState("visits");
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
            <EmptyState icon="mapPin" title="No location yet" message="The devotee's phone reports its location through the DRM app once it is linked and location is allowed all the time." />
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
        <StatTile label="Calls" value={number(d.calls.n)} sub={duration(d.calls.seconds)} icon="phone" />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { key: "visits", label: `Check-in / out (${d.visits.length})`, icon: "mapPin" as const },
          { key: "leads", label: `Leads (${d.leads.length})`, icon: "users" as const },
          { key: "receipts", label: `Receipts (${d.receipts.length})`, icon: "receipt" as const },
          { key: "bricks", label: `Bricks (${d.bricks.length})`, icon: "box" as const },
        ]}
      />

      {tab === "visits" && (
        <Card padded={false} className="overflow-hidden">
          <TableShell>
            <Thead>
              <Th>Date</Th>
              <Th>Left the temple (check-in)</Th>
              <Th>Back (check-out)</Th>
              <Th align="right">Time out</Th>
              <Th align="right">People met</Th>
              <Th align="right">Collected</Th>
              <Th>Where</Th>
            </Thead>
            <Tbody>
              {d.visits.length === 0 ? (
                <tr>
                  <Td colSpan={7}>
                    <EmptyState icon="mapPin" title="No trips yet" message="Each time the phone leaves the temple circle and comes back it is recorded here." />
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
                      {v.no_return ? <span className="text-ink-muted">did not return</span> : v.checked_out_at ? clockTime(v.checked_out_at) : v.returning_at ? <Badge tone="info" dot>Back {clockTime(v.returning_at)} - confirming</Badge> : <Badge tone="good" dot>Still out</Badge>}
                    </Td>
                    <Td align="right" className="whitespace-nowrap tabular-nums">{duration(visitSeconds(v, now))}</Td>
                    <Td align="right" className="tabular-nums">{number(v.people_met)}</Td>
                    <Td align="right" className="tabular-nums">{currency(v.donations_amount)}</Td>
                    <Td>
                      <span className="flex flex-wrap gap-x-3">
                        {mapLink(v.in_lat, v.in_lng) && (
                          <a href={mapLink(v.in_lat, v.in_lng)!} target="_blank" rel="noreferrer" className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
                            <Icon name="mapPin" size={13} /> Left
                          </a>
                        )}
                        {v.checked_out_at && !v.no_return && mapLink(v.out_lat, v.out_lng) && (
                          <a href={mapLink(v.out_lat, v.out_lng)!} target="_blank" rel="noreferrer" className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
                            <Icon name="mapPin" size={13} /> Back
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
                      {l.phone}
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
