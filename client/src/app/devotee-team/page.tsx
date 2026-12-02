"use client";

// The devotees, by branch: how their days went, where they checked in, and who they are. The admin sees
// Vizag, Kakinada and Rajahmundry (all, or one); a branch admin sees their own branch and nothing else.

import { useEffect, useMemo, useState } from "react";
import { apiClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { istDayPlus, istToday } from "@/lib/format";
import type { Branch } from "@/lib/devotee-team";
import { Badge, PageHeader, SegmentedControl, Tabs } from "@/components/ui";
import { OverviewView, VisitsView, type Scope } from "@/components/devotee-team/views";
import { AdminsView, BranchesView, DevoteesView } from "@/components/devotee-team/people";

type Tab = "overview" | "visits" | "devotees" | "admins" | "branches";
type Preset = "today" | "yesterday" | "week" | "month";

function rangeOf(p: Preset): { from: string; to: string } {
  const today = istToday();
  if (p === "yesterday") return { from: istDayPlus(-1), to: istDayPlus(-1) };
  if (p === "week") return { from: istDayPlus(-6), to: today };
  if (p === "month") return { from: istDayPlus(-29), to: today };
  return { from: today, to: today };
}

export default function DevoteeTeamPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [branches, setBranches] = useState<Branch[]>([]);
  const [locked, setLocked] = useState(false);
  // Every branch, by name: a branch admin sees only their own branch's settings but may transfer a devotee to any.
  const [allBranches, setAllBranches] = useState<Branch[]>([]);
  const [branch, setBranch] = useState("all");
  const [preset, setPreset] = useState<Preset>("today");
  const [tab, setTab] = useState<Tab>("overview");
  const [devotee, setDevotee] = useState<{ id: string; name: string }>({ id: "", name: "" });

  useEffect(() => {
    apiClient
      .get<{ branches: Branch[]; locked: boolean; all_branches?: Branch[] }>("/api/devotee-team/branches")
      .then((r) => {
        setBranches(r.branches);
        setLocked(r.locked);
        setAllBranches(r.all_branches ?? r.branches);
        if (r.locked && r.branches[0]) setBranch(r.branches[0].code);
      })
      .catch(() => undefined);
  }, []);

  const scope: Scope = useMemo(() => ({ branch, ...rangeOf(preset) }), [branch, preset]);
  const showBranch = branch === "all";
  const branchLabel = branches.find((b) => b.code === branch)?.name;

  const tabs = [
    { key: "overview", label: "Overview", icon: "chart" as const },
    { key: "visits", label: "Visits", icon: "mapPin" as const },
    { key: "devotees", label: "Devotees", icon: "users" as const },
    ...(isAdmin ? [{ key: "admins", label: "Admins", icon: "shield" as const }, { key: "branches", label: "Branches", icon: "settings" as const }] : []),
    // A branch's own admin can set where their temple is (for automatic visits), and nothing else here.
    ...(!isAdmin && locked ? [{ key: "branches", label: "Temple location", icon: "mapPin" as const }] : []),
  ];

  return (
    <div>
      <PageHeader
        eyebrow="Devotees"
        title={locked ? `Hare Krishna, ${user?.name ?? ""}`.trim().replace(/,$/, "") : "Devotee team"}
        subtitle="Who is out today, where they checked in, who they met and what they collected."
      />

      <Tabs className="mb-4" value={tab} onChange={(k) => setTab(k as Tab)} items={tabs} />

      {(tab === "overview" || tab === "visits" || tab === "devotees") && (
        <div className="mb-4 flex flex-wrap items-center gap-2.5">
          {locked ? (
            branchLabel && <Badge tone="brand">{branchLabel}</Badge>
          ) : (
            <SegmentedControl
              className="max-w-full"
              value={branch}
              onChange={(v) => setBranch(v)}
              options={[{ value: "all", label: "All" }, ...branches.map((b) => ({ value: b.code, label: b.name }))]}
            />
          )}
          {tab !== "devotees" && (
            <SegmentedControl
              className="max-w-full"
              value={preset}
              onChange={(v) => setPreset(v as Preset)}
              options={[
                { value: "today", label: "Today" },
                { value: "yesterday", label: "Yesterday" },
                { value: "week", label: "7 days" },
                { value: "month", label: "30 days" },
              ]}
            />
          )}
        </div>
      )}

      {tab === "overview" && (
        <OverviewView
          scope={scope}
          branches={branches}
          showBranch={showBranch}
          onOpenVisits={(id) => {
            setDevotee({ id, name: "" });
            setTab("visits");
          }}
        />
      )}
      {tab === "visits" && (
        <VisitsView
          scope={scope}
          devoteeId={devotee.id}
          devoteeName={devotee.name}
          branches={branches}
          showBranch={showBranch}
          onClearDevotee={() => setDevotee({ id: "", name: "" })}
        />
      )}
      {tab === "devotees" && <DevoteesView branch={branch} branches={branches} isAdmin={!!isAdmin} showBranch={showBranch} locked={locked} allBranches={allBranches} />}
      {tab === "admins" && isAdmin && <AdminsView branches={branches} />}
      {tab === "branches" && (isAdmin || locked) && <BranchesView branches={branches} onChanged={setBranches} isAdmin={!!isAdmin} />}
    </div>
  );
}
