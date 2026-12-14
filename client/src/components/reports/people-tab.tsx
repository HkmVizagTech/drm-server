"use client";

// People and places: how many people live where, a search for any city, state, area or pincode, who is there, and
// the top donors and people by role.

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { currency, number } from "@/lib/format";
import { Avatar, Card, EmptyState, Icon, Input, Skeleton, StatTile } from "@/components/ui";

interface Places {
  states: { state: string; count: number }[];
  cities: { city: string; state: string | null; count: number }[];
  total: number;
  placed: number;
}
interface Located {
  id: string;
  name: string;
  phone: string;
  city: string | null;
  state: string | null;
  pincode: string | null;
  area: string | null;
  total_donated: number;
  donation_count: number;
}

/** People by place: the states and cities DRM knows, a search box for any place or pincode, and who lives there. */
function PeopleByLocation() {
  const [places, setPlaces] = useState<Places | null>(null);
  const [state, setState] = useState("");
  const [city, setCity] = useState("");
  const [q, setQ] = useState("");
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<{ key: string; people: Located[]; capped: boolean } | null>(null);
  const key = `${state}|${city}|${q}`;
  // Loading is whenever what we hold is for another search.
  const people = result && result.key === key ? result.people : null;
  const capped = !!result && result.key === key && result.capped;

  useEffect(() => {
    apiClient.get<Places>("/api/reports/people/locations").then(setPlaces).catch(() => setPlaces({ states: [], cities: [], total: 0, placed: 0 }));
  }, []);
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 300);
    return () => clearTimeout(t);
  }, [typed]);
  useEffect(() => {
    let live = true;
    const qs = new URLSearchParams();
    if (state) qs.set("state", state);
    if (city) qs.set("city", city);
    if (q) qs.set("q", q);
    apiClient
      .get<{ people: Located[]; capped: boolean }>(`/api/reports/people/by-location?${qs.toString()}`)
      .then((r) => live && setResult({ key, people: r.people, capped: r.capped }))
      .catch(() => live && setResult({ key, people: [], capped: false }));
    return () => {
      live = false;
    };
  }, [state, city, q, key]);

  const cities = (places?.cities ?? []).filter((c) => !state || (c.state ?? "").toLowerCase() === state.toLowerCase()).slice(0, 24);
  const chip = (on: boolean) =>
    `rounded-full border px-3 py-1 text-sm transition-colors ${on ? "border-brand-600 bg-brand-600 text-white" : "border-line bg-surface text-ink hover:bg-sunken"}`;

  return (
    <section className="mb-7">
      <div className="mb-2 flex items-baseline gap-2 px-1">
        <h2 className="text-xl font-bold tracking-tight text-ink">People by location</h2>
        {places && (
          <span className="text-sm text-ink-muted">
            {number(places.placed)} of {number(places.total)} people have a place saved
          </span>
        )}
      </div>
      <Card className="space-y-3">
        <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Search a city, state, area or pincode" aria-label="Search people by location" />
        {places === null ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <>
            {places.states.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {places.states.slice(0, 14).map((s) => (
                  <button key={s.state} type="button" className={chip(state === s.state)} onClick={() => (setState(state === s.state ? "" : s.state), setCity(""))}>
                    {s.state} · {number(s.count)}
                  </button>
                ))}
              </div>
            )}
            {cities.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {cities.map((c) => (
                  <button key={c.city} type="button" className={chip(city === c.city)} onClick={() => setCity(city === c.city ? "" : c.city)}>
                    {c.city} · {number(c.count)}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </Card>
      <Card padded={false} className="mt-3 overflow-hidden">
        {people === null ? (
          <div className="space-y-2 p-4">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : people.length === 0 ? (
          <EmptyState icon="users" title="No one here yet" message="Only people with a city, state or pincode saved show in this list." />
        ) : (
          <ul className="divide-y divide-line-soft">
            {people.map((p) => (
              <li key={p.id}>
                <Link href={`/people/${p.id}`} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-sunken">
                  <Avatar name={p.name} size="lg" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[1rem] font-semibold text-ink">{p.name}</span>
                    <span className="block truncate text-[0.8125rem] text-ink-muted">
                      {[p.area, p.city, p.state, p.pincode].filter(Boolean).join(", ") || "-"} · <span className="tabular-nums">{p.phone}</span>
                    </span>
                  </span>
                  {p.total_donated > 0 && <span className="flex-none text-sm font-semibold tabular-nums text-ink">{currency(p.total_donated)}</span>}
                  <Icon name="chevronRight" size={15} className="flex-none text-ink-faint" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {capped && <p className="mt-1 px-1 text-xs text-ink-muted">Showing the first 500. Narrow it with a state, city or search.</p>}
    </section>
  );
}

interface TopDonor {
  id: string;
  name: string;
  phone: string;
  total_donated: number;
  donation_count: number;
}
interface RoleCount {
  role: string;
  count: number;
}

export function PeopleTab() {
  const [topDonors, setTopDonors] = useState<TopDonor[] | null>(null);
  const [roles, setRoles] = useState<RoleCount[] | null>(null);

  useEffect(() => {
    apiClient.get<TopDonor[]>("/api/reports/donors/top?limit=25").then(setTopDonors).catch(() => setTopDonors([]));
    apiClient.get<RoleCount[]>("/api/reports/people/roles").then(setRoles).catch(() => setRoles([]));
  }, []);

  const best = Math.max(1, ...(topDonors ?? []).map((d) => d.total_donated));

  return (
    <div>
      {/* People by role: one tile each, the way a widget shows a number. */}
      <section className="mb-7">
        <h2 className="mb-2 px-1 text-xl font-bold tracking-tight text-ink">People</h2>
        {roles === null ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
        ) : roles.length === 0 ? (
          <Card padded={false}>
            <EmptyState icon="users" title="No people yet" message="Donors, volunteers and devotees show here." />
          </Card>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {roles.map((r) => (
              <StatTile key={r.role} label={r.role.charAt(0).toUpperCase() + r.role.slice(1)} value={number(r.count)} icon="users" />
            ))}
          </div>
        )}
      </section>

      <PeopleByLocation />

      <section>
        <div className="mb-2 flex items-baseline gap-2 px-1">
          <h2 className="text-xl font-bold tracking-tight text-ink">Top donors</h2>
          <span className="text-sm text-ink-muted">by total given</span>
        </div>
        <Card padded={false} className="overflow-hidden">
          {topDonors === null ? (
            <div className="space-y-2 p-4">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : topDonors.length === 0 ? (
            <EmptyState icon="rupee" title="No donations yet" message="Top donors show here." />
          ) : (
            <ul className="divide-y divide-line-soft">
              {topDonors.map((d, i) => (
                <li key={d.id}>
                  <Link href={`/people/${d.id}`} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-sunken active:bg-neutral-100">
                    <span className="w-5 flex-none text-center text-sm font-semibold tabular-nums text-ink-faint">{i + 1}</span>
                    <Avatar name={d.name} size="lg" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[1rem] font-semibold text-ink">{d.name}</span>
                      <span className="mt-0.5 block text-[0.8125rem] text-ink-muted">
                        {number(d.donation_count)} {d.donation_count === 1 ? "donation" : "donations"}
                      </span>
                      {/* A thin bar against the biggest giver, so the shape of giving is visible at a glance. */}
                      <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-neutral-100">
                        <span className="block h-full rounded-full bg-brand-500" style={{ width: `${Math.max(4, (d.total_donated / best) * 100)}%` }} />
                      </span>
                    </span>
                    <span className="flex-none text-right text-[1rem] font-semibold tabular-nums text-ink">{currency(d.total_donated)}</span>
                    <Icon name="chevronRight" size={15} className="flex-none text-ink-faint" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </section>
    </div>
  );
}
