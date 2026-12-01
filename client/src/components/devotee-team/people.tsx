"use client";

// Who the devotees are and who runs each branch: add and edit devotees (with their branch), switch one
// off, and - for the admin - make a login for a branch's own admin.

import { useCallback, useEffect, useState } from "react";
import { apiClient } from "@/lib/api";
import { number } from "@/lib/format";
import type { Branch, BranchAdmin, TeamDevotee } from "@/lib/devotee-team";
import { toast } from "@/components/toast";
import { Alert, Avatar, Badge, Button, Card, EmptyState, Field, Input, Modal, SearchInput, Select, TableShell, Tbody, Td, Th, Thead, Toggle } from "@/components/ui";
import { LoadingRows, branchName } from "./views";

type Branches = { code: string; name: string }[];

/* ---------------------------------------------------------------------------- devotees */

export function DevoteesView({ branch, branches, isAdmin, showBranch }: { branch: string; branches: Branches; isAdmin: boolean; showBranch: boolean }) {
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
                <tr key={d.id} className={d.active ? "" : "opacity-60"}>
                  <Td>
                    <div className="flex items-center gap-2.5">
                      <Avatar name={d.name} size="sm" />
                      <div className="min-w-0">
                        <p className="font-medium text-ink">{d.name}</p>
                        {d.code && <p className="text-xs text-ink-muted">{d.code}</p>}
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
                    <button type="button" onClick={() => setEditing(d)} className="text-[13px] font-semibold text-brand-700 hover:underline">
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
  onClose,
  onSaved,
}: {
  devotee: TeamDevotee | null;
  branches: Branches;
  defaultBranch: string;
  isAdmin: boolean;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [name, setName] = useState(devotee?.name ?? "");
  const [phone, setPhone] = useState(devotee?.phone ?? "");
  const [code, setCode] = useState(devotee?.code ?? "");
  const [branch, setBranch] = useState(devotee?.branch ?? defaultBranch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!name.trim()) return setError("Enter the devotee’s name.");
    if (!devotee && !/^[6-9]\d{9}$/.test(phone.replace(/\D/g, "").slice(-10))) return setError("Enter a 10-digit WhatsApp number.");
    setBusy(true);
    try {
      if (devotee) await apiClient.patch(`/api/devotee-team/devotees/${devotee.id}`, { name, code, ...(isAdmin ? { branch } : {}) });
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
          <Field label="Branch" required>
            {isAdmin ? (
              <Select value={branch} onChange={setBranch} options={branches.map((b) => ({ value: b.code, label: b.name }))} ariaLabel="Branch" />
            ) : (
              <p className="flex h-11 items-center rounded-control bg-neutral-100 px-3 text-[15px] text-ink-soft">{branchName(branches, branch)}</p>
            )}
          </Field>
          <Field label="Devotee code (optional)" htmlFor="dv-code">
            <Input id="dv-code" value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}

/* ---------------------------------------------------------------------------- branch admins (admin only) */

export function AdminsView({ branches }: { branches: Branches }) {
  const [rows, setRows] = useState<BranchAdmin[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setRows((await apiClient.get<{ admins: BranchAdmin[] }>("/api/devotee-team/branch-admins")).admins);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load.");
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function setActive(a: BranchAdmin, on: boolean) {
    setRows((xs) => xs && xs.map((x) => (x.id === a.id ? { ...x, active: on } : x)));
    try {
      await apiClient.patch(`/api/devotee-team/branch-admins/${a.id}`, { active: on });
    } catch (e) {
      setRows((xs) => xs && xs.map((x) => (x.id === a.id ? { ...x, active: !on } : x)));
      toast(e instanceof Error ? e.message : "Could not save.");
    }
  }

  return (
    <div className="space-y-3">
      {error && <Alert tone="danger">{error}</Alert>}
      <p className="text-[13px] text-ink-muted">A branch admin signs in with an e-mail and password and sees only their own branch’s devotees.</p>
      <div className="flex justify-end">
        <Button icon="userPlus" onClick={() => setAdding(true)}>
          Add branch admin
        </Button>
      </div>
      <Card padded={false} className="overflow-hidden">
        <TableShell>
          <Thead>
            <Th>Name</Th>
            <Th>E-mail</Th>
            <Th>Branch</Th>
            <Th align="right">Active</Th>
          </Thead>
          <Tbody>
            {!rows ? (
              <LoadingRows rows={3} cols={4} />
            ) : rows.length === 0 ? (
              <tr>
                <Td colSpan={4}>
                  <EmptyState icon="shield" title="No branch admins yet" message="Add one for Kakinada and one for Rajahmundry." />
                </Td>
              </tr>
            ) : (
              rows.map((a) => (
                <tr key={a.id} className={a.active ? "" : "opacity-60"}>
                  <Td className="font-medium text-ink">{a.name}</Td>
                  <Td>{a.email}</Td>
                  <Td>
                    <Badge tone="brand">{branchName(branches, a.branch)}</Badge>
                  </Td>
                  <Td align="right">
                    <Toggle on={a.active} onChange={(on) => void setActive(a, on)} label={`${a.name} active`} />
                  </Td>
                </tr>
              ))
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
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [branch, setBranch] = useState(branches.find((b) => b.code !== "vizag")?.code ?? branches[0]?.code ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      await apiClient.post("/api/devotee-team/branch-admins", { name, email, password, branch });
      toast(`${name.trim()} added`);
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
        <Field label="E-mail ID" htmlFor="ba-email" required>
          <Input id="ba-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Password" htmlFor="ba-pass" required hint="At least 8 characters. Share it with them privately.">
          <Input id="ba-pass" type="text" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Branch" required>
          <Select value={branch} onChange={setBranch} options={branches.map((b) => ({ value: b.code, label: b.name }))} ariaLabel="Branch" />
        </Field>
      </div>
    </Modal>
  );
}

/* ---------------------------------------------------------------------------- what each branch may do (admin only) */

export function BranchesView({ branches, onChanged }: { branches: Branch[]; onChanged: (next: Branch[]) => void }) {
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
      <p className="text-[13px] text-ink-muted">
        Choose what each branch&rsquo;s devotees can do. When something is off, its button and tab disappear for them, and the server refuses it too.
      </p>
      <Card padded={false} className="overflow-hidden">
        <ul className="divide-y divide-line-soft">
          {branches.map((b) => (
            <li key={b.code} className="px-4 py-4">
              <p className="mb-3 text-[17px] font-semibold text-ink">{b.name}</p>
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <span className="min-w-0">
                    <span className="block text-[15px] font-medium text-ink">Brick records</span>
                    <span className="block text-[13px] text-ink-muted">Devotees can add a brick record and see their own.</span>
                  </span>
                  <Toggle on={!!b.allow_bricks} disabled={busy === `${b.code}:allow_bricks`} onChange={(on) => void flip(b, "allow_bricks", on)} label={`${b.name} brick records`} />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="min-w-0">
                    <span className="block text-[15px] font-medium text-ink">Raise receipts</span>
                    <span className="block text-[13px] text-ink-muted">Devotees can raise donation receipts from their phone.</span>
                  </span>
                  <Toggle on={!!b.allow_receipts} disabled={busy === `${b.code}:allow_receipts`} onChange={(on) => void flip(b, "allow_receipts", on)} label={`${b.name} receipts`} />
                </div>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
