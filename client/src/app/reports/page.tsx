"use client";

// Reports: money in against the period before it, donors new and returning (with lists to act on), and people by
// place. One period picker drives the first two tabs; every list can be downloaded.

import { useState } from "react";
import { PageHeader, Tabs } from "@/components/ui";
import { usePeriod } from "@/components/reports/shared";
import { CollectionsTab } from "@/components/reports/collections-tab";
import { DonorsTab } from "@/components/reports/donors-tab";
import { PeopleTab } from "@/components/reports/people-tab";

export default function ReportsPage() {
  const [tab, setTab] = useState("collections");
  const { period, picker } = usePeriod("30");

  return (
    <div>
      <PageHeader eyebrow="Insight" title="Reports" subtitle="What came in, who is giving, who has gone quiet, and where people are." />
      <Tabs
        variant="pill"
        className="mb-4"
        items={[
          { key: "collections", label: "Collections", icon: "rupee" },
          { key: "donors", label: "Donors", icon: "users" },
          { key: "people", label: "People & places", icon: "target" },
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab !== "people" && <div className="mb-4">{picker}</div>}
      {tab === "collections" && <CollectionsTab key={`${period.from}|${period.to}`} period={period} />}
      {tab === "donors" && <DonorsTab key={`${period.from}|${period.to}`} period={period} />}
      {tab === "people" && <PeopleTab />}
    </div>
  );
}
