"use client";

// Who gives most, and who the temple's people are - as two plain lists, like the iPhone's grouped lists:
// the section title above, one rounded card of rows under it.

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { currency, number } from "@/lib/format";
import { Avatar, Card, EmptyState, Icon, PageHeader, Skeleton, StatTile } from "@/components/ui";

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

export default function ReportsPage() {
  const [topDonors, setTopDonors] = useState<TopDonor[] | null>(null);
  const [roles, setRoles] = useState<RoleCount[] | null>(null);

  useEffect(() => {
    apiClient.get<TopDonor[]>("/api/reports/donors/top").then(setTopDonors).catch(() => setTopDonors([]));
    apiClient.get<RoleCount[]>("/api/reports/people/roles").then(setRoles).catch(() => setRoles([]));
  }, []);

  const best = Math.max(1, ...(topDonors ?? []).map((d) => d.total_donated));

  return (
    <div>
      <PageHeader eyebrow="Insight" title="Reports" subtitle="Top donors and people by role." />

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
