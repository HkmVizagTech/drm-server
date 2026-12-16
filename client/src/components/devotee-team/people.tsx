"use client";

// Who the devotees are and who runs each branch: add and edit devotees (with their branch), switch one
// off, and - for the admin - make a login for a branch's own admin.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { apiClient } from "@/lib/api";
import { number } from "@/lib/format";
import { whereAmI, type Branch, type BranchAdmin, type DevoteeAdmin, type TeamDevotee } from "@/lib/devotee-team";
import { toast } from "@/components/toast";
import { Alert, Avatar, Badge, Button, Card, EmptyState, Field, Input, Modal, SearchInput, Select, TableShell, Tbody, Td, Th, Thead, Toggle } from "@/components/ui";
import { LoadingRows, branchName, openDevotee } from "./views";

type Branches = { code: string; name: string }[];

/* ---------------------------------------------------------------------------- devotees */

export function DevoteesView({
  branch,
  branches,
  isAdmin,
  showBranch,
  locked,
  allBranches,
}: {
  branch: string;
  branches: Branches;
  isAdmin: boolean;
  showBranch: boolean;
  /** A branch admin: held to one branch, but may transfer a devotee out to any other. */
  locked: boolean;
  allBranches: Branches;
}) {
  const router = useRouter();
  const [rows, setRows] = useState<TeamDevotee[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<TeamDevotee | "new" | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get<{ devotees: TeamDevotee[] }>(`/api/devotee-team/devotees?${new URLSearchParams({ branch, search })}`);
      setRows(r.devotees);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load.");
    }
  }, [branch, search]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), search ? 250 : 0);
    return () => window.clearTimeout(t);
  }, [load, search]);

  async function setActive(d: TeamDevotee, on: boolean) {
    setRows((xs) => xs && xs.map((x) => (x.id === d.id ? { ...x, active: on } : x)));
    try {
      await apiClient.patch(`/api/devotee-team/devotees/${d.id}`, { active: on });
      toast(on ? `${d.name} switched on` : `${d.name} switched off`);
    } catch (e) {
      setRows((xs) => xs && xs.map((x) => (x.id === d.id ? { ...x, active: !on } : x)));
      toast(e instanceof Error ? e.message : "Could not save.");
    }
  }

  return (
    <div className="space-y-3">
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search name or number" className="min-w-0 flex-1 sm:max-w-xs sm:flex-none" />
        <Button icon="userPlus" className="ml-auto" onClick={() => setEditing("new")}>
          Add devotee
        </Button>
      </div>

      <Card padded={false} className="overflow-hidden">
        <TableShell>
          <Thead>
            <Th>Devotee</Th>
            {showBranch && <Th>Branch</Th>}
            <Th>WhatsApp</Th>
            <Th align="right">Leads</Th>
            <Th>Status</Th>
            <Th align="right">Active</Th>
            <Th>{""}</Th>
          </Thead>
          <Tbody>
            {!rows ? (
              <LoadingRows rows={5} cols={6} />
            ) : rows.length === 0 ? (
              <tr>
                <Td colSpan={7}>
                  <EmptyState icon="users" title="No devotees yet" message="Add a devotee with their WhatsApp number. They sign in with a code sent there." />
                </Td>
              </tr>
            ) : (
              rows.map((d) => (
                <tr key={d.id} onClick={openDevotee(router, d.id)} className={`cursor-pointer hover:bg-sunken/60 ${d.active ? "" : "opacity-60"}`}>
                  <Td>
                    <div className="flex items-center gap-2.5">
                      <Avatar name={d.name} size="sm" />
                      <div className="min-w-0">
                        <Link href={`/devotee-team/${d.id}`} className="font-medium text-ink hover:text-brand-700 hover:underline">{d.name}</Link>
                        {d.code && <p className="text-xs text-ink-muted">{d.code}</p>}
                        {d.manages_branch && (
                          <p className="mt-0.5">
                            <Badge tone="info" icon="shield">
                              Admin of {branchName(branches, d.manages_branch)}
                            </Badge>
                          </p>
                        )}
                      </div>
                    </div>
                  </Td>
                  {showBranch && (
                    <Td>
                      <Badge tone="brand">{branchName(branches, d.branch)}</Badge>
                    </Td>
                  )}
                  <Td className="tabular-nums">{d.phone}</Td>
                  <Td align="right" className="tabular-nums">
                    {number(d.leads)}
                  </Td>
                  <Td>
                    {d.checked_in ? (
                      <Badge tone="good" dot>
                        Checked in
                      </Badge>
                    ) : d.has_signed_in ? (
                      <Badge tone="neutral">Signed in before</Badge>
                    ) : (
                      <Badge tone="warn">Never signed in</Badge>
                    )}
                  </Td>
                  <Td align="right">
                    <Toggle on={d.active} onChange={(on) => void setActive(d, on)} label={`${d.name} active`} />
                  </Td>
                  <Td align="right">
                    <button type="button" onClick={() => setEditing(d)} className="text-[0.8125rem] font-semibold text-brand-700 hover:underline">
                      Edit
                    </button>
                  </Td>
                </tr>
              ))
            )}
          </Tbody>
        </TableShell>
      </Card>

      {editing && (
        <DevoteeDialog
          devotee={editing === "new" ? null : editing}
          branches={branches}
          defaultBranch={branch !== "all" ? branch : branches[0]?.code ?? "vizag"}
          isAdmin={isAdmin}
          locked={locked}
          allBranches={allBranches}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await load();
          }}
        />
      )}
    </div>
  );
}

function DevoteeDialog({
  devotee,
  branches,
  defaultBranch,
  isAdmin,
  locked,
  allBranches,
  onClose,
  onSaved,
}: {
  devotee: TeamDevotee | null;
  branches: Branches;
  defaultBranch: string;
  isAdmin: boolean;
  locked: boolean;
  allBranches: Branches;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [name, setName] = useState(devotee?.name ?? "");
  const [phone, setPhone] = useState(devotee?.phone ?? "");
  const [code, setCode] = useState(devotee?.code ?? "");
  const [branch, setBranch] = useState(devotee?.branch ?? defaultBranch);
  // "": not an admin. Otherwise the branch this devotee runs.
  const [manages, setManages] = useState(devotee?.manages_branch ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!name.trim()) return setError("Enter the devotee’s name.");
    if (!devotee && !/^[6-9]\d{9}$/.test(phone.replace(/\D/g, "").slice(-10))) return setError("Enter a 10-digit WhatsApp number.");
    setBusy(true);
    try {
      if (devotee) await apiClient.patch(`/api/devotee-team/devotees/${devotee.id}`, { name, code, ...(isAdmin ? { branch, manages_branch: manages || null } : locked ? { branch } : {}) });
      else await apiClient.post("/api/devotee-team/devotees", { name, phone, code, branch });
      toast(devotee ? "Saved" : `${name.trim()} added`);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
      setBusy(false);
    }
  }

  return (
    <Modal
      title={devotee ? "Edit devotee" : "Add devotee"}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Name" htmlFor="dv-name" required>
          <Input id="dv-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="WhatsApp number" htmlFor="dv-phone" required hint={devotee ? "The number cannot be changed here." : "They sign in with a code sent to this number."}>
          <Input
            id="dv-phone"
            value={phone}
            disabled={!!devotee}
            inputMode="tel"
            className="tabular-nums"
            placeholder="10-digit number"
            onChange={(e) => setPhone(e.target.value.replace(/[^\d+\s]/g, ""))}
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label={locked && devotee ? "Branch (transfer to)" : "Branch"}
            required
            hint={locked && devotee && branch !== devotee.branch ? "They will move to this branch and leave yours. You will no longer see them." : undefined}
          >
            {isAdmin || (locked && devotee) ? (
              <Select
                value={branch}
                onChange={setBranch}
                options={(isAdmin ? branches : allBranches).map((b) => ({ value: b.code, label: b.name }))}
                ariaLabel="Branch"
              />
            ) : (
              <p className="flex h-11 items-center rounded-control bg-neutral-100 px-3 text-[0.9375rem] text-ink-soft">{branchName(branches, branch)}</p>
            )}
          </Field>
          <Field label="Devotee code (optional)" htmlFor="dv-code">
            <Input id="dv-code" value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
        </div>
        {isAdmin && devotee && (
          <Field
            label="Branch admin"
            hint="Makes this devotee the admin of a branch. They keep their devotee app and also get the Admin panel for that branch, and only that branch."
          >
            <Select
              value={manages}
              onChange={setManages}
              ariaLabel="Branch admin of"
              options={[{ value: "", label: "Not an admin" }, ...branches.map((b) => ({ value: b.code, label: `Admin of ${b.name}` }))]}
            />
          </Field>
        )}
      </div>
    </Modal>
  );
}

/* ---------------------------------------------------------------------------- branch admins (admin only) */

export function AdminsView({ branches }: { branches: Branches }) {
  const [people, setPeople] = useState<DevoteeAdmin[] | null>(null);
  const [legacy, setLegacy] = useState<BranchAdmin[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await apiClient.get<{ admins: BranchAdmin[]; devotee_admins: DevoteeAdmin[] }>("/api/devotee-team/branch-admins");
      setPeople(r.devotee_admins);
      setLegacy(r.admins);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load.");
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function remove(a: DevoteeAdmin) {
    try {
      await apiClient.patch(`/api/devotee-team/devotees/${a.id}`, { manages_branch: null });
      toast(`${a.name} is no longer a branch admin`);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not save.");
    }
  }

  async function setLegacyActive(a: BranchAdmin, on: boolean) {
    setLegacy((xs) => xs.map((x) => (x.id === a.id ? { ...x, active: on } : x)));
    try {
      await apiClient.patch(`/api/devotee-team/branch-admins/${a.id}`, { active: on });
    } catch (e) {
      setLegacy((xs) => xs.map((x) => (x.id === a.id ? { ...x, active: !on } : x)));
      toast(e instanceof Error ? e.message : "Could not save.");
    }
  }

  return (
    <div className="space-y-3">
      {error && <Alert tone="danger">{error}</Alert>}
      <p className="text-[0.8125rem] text-ink-muted">
        A branch admin signs in with their WhatsApp number, like every devotee. They keep their devotee app and also get the Admin panel for their branch, and only that branch.
        You can also make any devotee an admin from the Devotees tab.
      </p>
      <div className="flex justify-end">
        <Button icon="userPlus" onClick={() => setAdding(true)}>
          Add branch admin
        </Button>
      </div>
      <Card padded={false} className="overflow-hidden">
        <TableShell>
          <Thead>
            <Th>Name</Th>
            <Th>Signs in with</Th>
            <Th>Admin of</Th>
            <Th>{""}</Th>
          </Thead>
          <Tbody>
            {!people ? (
              <LoadingRows rows={3} cols={4} />
            ) : people.length === 0 && legacy.length === 0 ? (
              <tr>
                <Td colSpan={4}>
                  <EmptyState icon="shield" title="No branch admins yet" message="Add one for Kakinada and one for Rajahmundry, with their WhatsApp number." />
                </Td>
              </tr>
            ) : (
              <>
                {people.map((a) => (
                  <tr key={a.id} className={a.active ? "" : "opacity-60"}>
                    <Td>
                      <div className="flex items-center gap-2.5">
                        <Avatar name={a.name} size="sm" />
                        <p className="font-medium text-ink">{a.name}</p>
                      </div>
                    </Td>
                    <Td className="tabular-nums">WhatsApp · {a.phone}</Td>
                    <Td>
                      <Badge tone="brand">{branchName(branches, a.manages_branch)}</Badge>
                    </Td>
                    <Td align="right">
                      <button type="button" onClick={() => void remove(a)} className="text-[0.8125rem] font-semibold text-danger hover:underline">
                        Remove admin
                      </button>
                    </Td>
                  </tr>
                ))}
                {legacy.map((a) => (
                  <tr key={a.id} className={a.active ? "" : "opacity-60"}>
                    <Td>
                      <div className="flex items-center gap-2.5">
                        <Avatar name={a.name} size="sm" />
                        <p className="font-medium text-ink">{a.name}</p>
                      </div>
                    </Td>
                    <Td>E-mail · {a.email}</Td>
                    <Td>
                      <Badge tone="brand">{branchName(branches, a.branch)}</Badge>
                    </Td>
                    <Td align="right">
                      <Toggle on={a.active} onChange={(on) => void setLegacyActive(a, on)} label={`${a.name} active`} />
                    </Td>
                  </tr>
                ))}
              </>
            )}
          </Tbody>
        </TableShell>
      </Card>
      {adding && (
        <AddAdminDialog
          branches={branches}
          onClose={() => setAdding(false)}
          onSaved={async () => {
            setAdding(false);
            await load();
          }}
        />
      )}
    </div>
  );
}

function AddAdminDialog({ branches, onClose, onSaved }: { branches: Branches; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [branch, setBranch] = useState(branches.find((b) => b.code !== "vizag")?.code ?? branches[0]?.code ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!name.trim()) return setError("Enter a name.");
    if (!/^[6-9]\d{9}$/.test(phone.replace(/\D/g, "").slice(-10))) return setError("Enter a 10-digit WhatsApp number.");
    setBusy(true);
    try {
      const r = await apiClient.post<{ existing?: boolean }>("/api/devotee-team/branch-admins", { name, phone, branch });
      toast(r.existing ? `${name.trim()} is now a branch admin` : `${name.trim()} added`);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Add branch admin"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void save()}>
            Add
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Name" htmlFor="ba-name" required>
          <Input id="ba-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="WhatsApp number" htmlFor="ba-phone" required hint="They sign in with a code sent to this number. If it is already on the devotee list, they become an admin of the branch you pick.">
          <Input id="ba-phone" value={phone} inputMode="tel" className="tabular-nums" placeholder="10-digit number" onChange={(e) => setPhone(e.target.value.replace(/[^\d+\s]/g, ""))} />
        </Field>
        <Field label="Admin of branch" required>
          <Select value={branch} onChange={setBranch} options={branches.map((b) => ({ value: b.code, label: b.name }))} ariaLabel="Branch" />
        </Field>
      </div>
    </Modal>
  );
}

/* ---------------------------------------------------------------------------- the temple's pin (admin only) */

/**
 * Where the branch's temple is, and how far from it counts as "out". The Android app watches this
 * circle: leaving it starts a visit, coming back ends it. Best set while standing at the temple.
 */
function TempleBlock({ branch, onSaved }: { branch: Branch; onSaved: (next: Partial<Branch>) => void }) {
  const set = branch.temple_lat != null && branch.temple_lng != null;
  const [lat, setLat] = useState(set ? String(branch.temple_lat) : "");
  const [lng, setLng] = useState(set ? String(branch.temple_lng) : "");
  const [radius, setRadius] = useState(String(branch.temple_radius_m ?? 150));
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);

  async function here() {
    setLocating(true);
    try {
      const h = await whereAmI();
      setLat(h.lat.toFixed(6));
      setLng(h.lng.toFixed(6));
      toast(`Location found (accurate to about ${Math.round(h.accuracy)} m). Press Save.`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not find your location.");
    } finally {
      setLocating(false);
    }
  }

  async function save(clear = false) {
    setBusy(true);
    try {
      const r = await apiClient.patch<{ branch: Branch }>(`/api/devotee-team/branches/${branch.code}`, {
        temple_lat: clear ? null : lat.trim() === "" ? undefined : Number(lat),
        temple_lng: clear ? null : lng.trim() === "" ? undefined : Number(lng),
        temple_radius_m: Number(radius),
      });
      onSaved(r.branch);
      if (clear) {
        setLat("");
        setLng("");
      }
      toast(clear ? `${branch.name}: temple location removed` : `${branch.name}: temple location saved`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-control border border-line-soft bg-sunken/50 p-3">
      <div className="mb-2 flex items-start justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-[0.9375rem] font-medium text-ink">Temple location</span>
          <span className="block text-[0.8125rem] text-ink-muted">
            Automatic visits: when a devotee&rsquo;s phone leaves this circle a visit starts, and when it comes back the visit ends. Trips under 10 minutes are ignored. Needs the Android app.
          </span>
        </span>
        <Badge tone={set ? "good" : "neutral"}>{set ? "On" : "Off"}</Badge>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Field label="Latitude" htmlFor={`lat-${branch.code}`}>
          <Input id={`lat-${branch.code}`} value={lat} inputMode="decimal" className="tabular-nums" placeholder="17.7231" onChange={(e) => setLat(e.target.value)} />
        </Field>
        <Field label="Longitude" htmlFor={`lng-${branch.code}`}>
          <Input id={`lng-${branch.code}`} value={lng} inputMode="decimal" className="tabular-nums" placeholder="83.3012" onChange={(e) => setLng(e.target.value)} />
        </Field>
        <Field label="Radius (metres)" htmlFor={`rad-${branch.code}`}>
          <Input id={`rad-${branch.code}`} value={radius} inputMode="numeric" className="tabular-nums" onChange={(e) => setRadius(e.target.value.replace(/\D/g, ""))} />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="secondary" icon="locate" loading={locating} onClick={() => void here()}>
          Use my current location
        </Button>
        <Button loading={busy} onClick={() => void save()}>
          Save
        </Button>
        {set && (
          <Button variant="secondary" disabled={busy} onClick={() => void save(true)}>
            Turn off
          </Button>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- what each branch may do (admin only) */

export function BranchesView({ branches, onChanged, isAdmin = true }: { branches: Branch[]; onChanged: (next: Branch[]) => void; isAdmin?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);

  async function flip(b: Branch, field: "allow_bricks" | "allow_receipts", on: boolean) {
    setBusy(`${b.code}:${field}`);
    try {
      const r = await apiClient.patch<{ branch: Branch }>(`/api/devotee-team/branches/${b.code}`, { [field]: on });
      onChanged(branches.map((x) => (x.code === b.code ? { ...x, ...r.branch } : x)));
      toast(`${b.name}: ${field === "allow_bricks" ? "brick records" : "receipts"} ${on ? "on" : "off"}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-[0.8125rem] text-ink-muted">
        {isAdmin
          ? "Choose what each branch’s devotees can do. When something is off, its button and tab disappear for them, and the server refuses it too. You can also set each temple’s location for automatic visits."
          : "Set where your temple is. Devotees’ phones check in automatically when they leave it and check out when they come back. You can change it any time."}
      </p>
      <Card padded={false} className="overflow-hidden">
        <ul className="divide-y divide-line-soft">
          {branches.map((b) => (
            <li key={b.code} className="px-4 py-4">
              <p className="mb-3 text-[1.0625rem] font-semibold text-ink">{b.name}</p>
              <div className="space-y-3">
                {isAdmin && (<>
                <div className="flex items-center justify-between gap-4">
                  <span className="min-w-0">
                    <span className="block text-[0.9375rem] font-medium text-ink">Brick records</span>
                    <span className="block text-[0.8125rem] text-ink-muted">Devotees can add a brick record and see their own.</span>
                  </span>
                  <Toggle on={!!b.allow_bricks} disabled={busy === `${b.code}:allow_bricks`} onChange={(on) => void flip(b, "allow_bricks", on)} label={`${b.name} brick records`} />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="min-w-0">
                    <span className="block text-[0.9375rem] font-medium text-ink">Raise receipts</span>
                    <span className="block text-[0.8125rem] text-ink-muted">Devotees can raise donation receipts from their phone.</span>
                  </span>
                  <Toggle on={!!b.allow_receipts} disabled={busy === `${b.code}:allow_receipts`} onChange={(on) => void flip(b, "allow_receipts", on)} label={`${b.name} receipts`} />
                </div>
                </>)}
                <TempleBlock branch={b} onSaved={(next) => onChanged(branches.map((x) => (x.code === b.code ? { ...x, ...next } : x)))} />
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
