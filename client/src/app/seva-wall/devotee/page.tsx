"use client";

// Add record, for a devotee: the name to print on the brick and the amount are required;
// the receipt number is optional. Rs 1,500 is one brick, so the amount decides how many names can be added. The record joins the same list the team works from.

import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { currency, shortDate } from "@/lib/format";
import { Alert, Badge, Button, EmptyState, Field, Input, Modal, SegmentedControl, Select, TableShell, Tbody, Td, Th, Thead } from "@/components/ui";
import { NamesField, fitNames } from "@/components/seva-wall/names-field";
import { readBase64, shrink } from "@/lib/brick-picture";
import { toast } from "@/components/toast";
import { WHATSAPP_PATH, digitsOf, thanksMessage } from "@/components/seva-wall/wall-table";

type Kind = "brick" | "square" | "mandir";
interface Mine {
  ref: string;
  donor_name: string | null;
  honoree_name: string | null;
  phone: string | null;
  amount: number;
  receipt_number: string | null;
  kind: Kind;
  status: "to_print" | "needs_reprint" | "in_review" | "sent";
  created_at: string;
  has_image: boolean;
  uploaded_at: string | null;
  image_url: string | null;
  share_url: string | null;
  /** The crate the printed brick is kept in, once the printer has put it away. */
  crate: string | null;
  donated_on: string | null;
  priority: "high" | "medium" | "low";
}

const KIND_WORDS: Record<Kind, string> = { brick: "Brick seva", square: "Square foot seva", mandir: "Mandir nirmana seva" };

/** Where the brick stands, in the devotee's words. The picture comes only once a caller has approved it. */
function standing(r: Mine): { label: string; tone: "neutral" | "warn" | "good" | "info" } {
  if (r.status === "sent") return { label: "Approved - picture ready", tone: "good" };
  if (r.status === "in_review") return { label: r.has_image ? "Picture added - waiting for approval" : "Printed - waiting for approval", tone: "info" };
  if (r.status === "needs_reprint") return { label: "Being printed again", tone: "warn" };
  return { label: "Waiting to be printed", tone: "neutral" };
}

/** The brick's picture, small; opens large in a window. Fetched with the login, which an <img src> cannot carry. */
function Thumb({ row }: { row: Mine }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    apiClient
      .getBlob(`/api/seva-wall/mine/${row.ref}/image`)
      .then((b) => {
        if (!live) return;
        made = URL.createObjectURL(b);
        setUrl(made);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [row.ref, row.uploaded_at]);

  if (failed) return <span className="text-xs text-ink-muted">Could not load</span>;
  if (!url) return <span className="inline-block h-14 w-14 animate-pulse rounded-control bg-sunken" />;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} title="View picture" className="block rounded-control">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="Printed brick" className="h-14 w-14 rounded-control object-cover ring-1 ring-line-soft" />
      </button>
      {open && (
        <Modal title={`${row.honoree_name ?? row.donor_name ?? "Brick"} - ${KIND_WORDS[row.kind]}`} onClose={() => setOpen(false)} wide>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt="Printed brick" className="mx-auto max-h-[70vh] w-auto rounded-control" />
        </Modal>
      )}
    </>
  );
}

/** Opens the donor's WhatsApp chat with the thank-you and the picture's link already typed; the devotee presses Send. */
function WhatsAppLink({ row, onShared }: { row: Mine; onShared: () => void }) {
  const to = digitsOf(row.phone);
  if (!row.has_image || to.length < 10) return <span className="text-ink-faint">-</span>;
  // A devotee sends only the thanks and the picture: no invitation to contribute, no link for it.
  const text = thanksMessage({ donor_name: row.donor_name, kind: row.kind, image_url: row.image_url, share_url: row.share_url }, false, null);
  return (
    <a
      href={`https://wa.me/${to}?text=${encodeURIComponent(text)}`}
      target="_blank"
      rel="noreferrer"
      onClick={() => {
        // Sharing before approval finishes the brick for the callers, so they do not send it again.
        if (row.status === "in_review") void apiClient.post(`/api/seva-wall/mine/${row.ref}/shared`, {}).then(onShared).catch(() => undefined);
      }}
      title={`Message ${row.donor_name ?? "the donor"} on WhatsApp`}
      aria-label={`Message ${row.donor_name ?? "the donor"} on WhatsApp`}
      className="inline-grid h-9 w-9 place-items-center rounded-control text-[#25D366] ring-1 ring-inset ring-line-soft transition-colors hover:bg-[#25D366]/10"
    >
      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
        <path d={WHATSAPP_PATH} />
      </svg>
    </a>
  );
}

/** Correct the details of a brick the devotee added. Name to print and amount only while it is not printed. */
function EditRecord({ row, onClose, onSaved }: { row: Mine; onClose: () => void; onSaved: () => void }) {
  const notPrinted = row.status === "to_print" || row.status === "needs_reprint";
  const [f, setF] = useState({
    donor_name: row.donor_name ?? "",
    phone: row.phone ?? "",
    honoree_name: row.honoree_name ?? "",
    amount: String(row.amount),
    receipt_number: row.receipt_number ?? "",
    donated_on: row.donated_on ?? "",
    priority: row.priority,
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const phone = f.phone.replace(/\D/g, "").slice(-10);
  const bad = {
    donor: !f.donor_name.trim(),
    phone: phone.length < 10,
    name: notPrinted && !f.honoree_name.trim(),
    amount: notPrinted && !(Number(f.amount) >= 1500),
  };
  async function save() {
    setShown(true);
    setError(null);
    if (Object.values(bad).some(Boolean)) return;
    setBusy(true);
    try {
      await apiClient.patch(`/api/seva-wall/mine/${row.ref}`, { ...f, phone });
      toast.success("Saved");
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={`Edit - ${row.honoree_name ?? row.donor_name ?? "brick"}`} onClose={onClose}>
      {error && <Alert tone="danger">{error}</Alert>}
      {!notPrinted && <p className="mb-3 text-sm text-ink-muted">This brick is already printed, so the name on it and the amount cannot change.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Donor name" required error={shown && bad.donor ? "Enter the donor name." : undefined}>
          <Input value={f.donor_name} onChange={(e) => set({ donor_name: e.target.value })} invalid={shown && bad.donor} />
        </Field>
        <Field label="Donor phone number" required error={shown && bad.phone ? "Enter the 10-digit number." : undefined}>
          <Input inputMode="numeric" value={f.phone} onChange={(e) => set({ phone: e.target.value })} invalid={shown && bad.phone} />
        </Field>
        <Field label="Name to print" required={notPrinted} error={shown && bad.name ? "Enter the name to print." : undefined}>
          <Input value={f.honoree_name} disabled={!notPrinted} onChange={(e) => set({ honoree_name: e.target.value })} invalid={shown && bad.name} />
        </Field>
        <Field label="Amount donated" error={shown && bad.amount ? "Enter 1500 or more." : undefined}>
          <Input inputMode="numeric" value={f.amount} disabled={!notPrinted} onChange={(e) => set({ amount: e.target.value })} invalid={shown && bad.amount} />
        </Field>
        <Field label="Donation receipt no." hint="Optional">
          <Input value={f.receipt_number} onChange={(e) => set({ receipt_number: e.target.value })} />
        </Field>
        <Field label="Donation date" hint="Optional">
          <Input type="date" value={f.donated_on} onChange={(e) => set({ donated_on: e.target.value })} />
        </Field>
        <Field label="Priority" hint="High is printed first">
          <Select value={f.priority} onChange={(v) => set({ priority: v as Mine["priority"] })} ariaLabel="Priority">
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </Select>
        </Field>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button loading={busy} onClick={() => void save()}>Save changes</Button>
      </div>
    </Modal>
  );
}

const EMPTY = { donor_name: "", phone: "", amount: "", receipt_number: "", donated_on: "", priority: "medium" };
const NO_NAMES = [""];

export default function DevoteeAddRecordPage() {
  const { user } = useAuth();
  const [f, setF] = useState(EMPTY);
  const [names, setNames] = useState<string[]>(NO_NAMES);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const set = (p: Partial<typeof EMPTY>) => setF((x) => ({ ...x, ...p }));
  const [mine, setMine] = useState<Mine[] | null>(null);
  const [show, setShow] = useState<"all" | "not_printed" | "waiting" | "approved">("all");
  const [search, setSearch] = useState("");
  // Uploading the picture of a brick that is not printed yet: pick a file, it goes to the callers to approve.
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadFor = useRef<string | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const [editing, setEditing] = useState<Mine | null>(null);
  async function onPicked(picked: File | undefined) {
    const ref = uploadFor.current;
    if (fileRef.current) fileRef.current.value = "";
    if (!picked || !ref) return;
    if (!/^image\/(jpeg|png|webp)$/.test(picked.type)) return toast.error("Use a JPG, PNG or WebP picture.");
    setUploading(ref);
    try {
      const file = await shrink(picked);
      if (file.size > 5 * 1024 * 1024) throw new Error("That picture is over 5 MB. Use a smaller one.");
      await apiClient.post(`/api/seva-wall/mine/${ref}/image`, { mime: file.type, base64: await readBase64(file) });
      toast.success("Picture uploaded", "It has gone to the callers to approve.");
      await loadMine();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not upload the picture.");
    } finally {
      setUploading(null);
    }
  }

  const loadMine = useCallback(async () => {
    try {
      const r = await apiClient.get<{ rows: Mine[] }>("/api/seva-wall/mine");
      setMine(r.rows);
    } catch {
      setMine([]);
    }
  }, []);
  useEffect(() => {
    if (user?.role === "devotee") void loadMine();
  }, [user?.role, loadMine]);

  const phone = f.phone.replace(/\D/g, "");
  const amountNum = Number(f.amount);
  const missing = {
    honoree_name: names.some((n) => !n.trim()),
    donor_name: !f.donor_name.trim(),
    phone: phone.length < 10,
    amount: !(Number(f.amount) >= 1500),
  };
  const invalid = Object.values(missing).some(Boolean);

  async function save() {
    setShown(true);
    setError(null);
    setAdded(null);
    if (invalid) return;
    setBusy(true);
    try {
      await apiClient.post("/api/seva-wall/devotee-record", {
        donor_name: f.donor_name.trim(),
        honoree_names: names.map((n) => n.trim()),
        phone,
        amount: f.amount,
        receipt_number: f.receipt_number.trim(),
        donated_on: f.donated_on,
        priority: f.priority,
      });
      setAdded(names.map((n) => n.trim()).join(", "));
      setF(EMPTY);
      setNames(NO_NAMES);
      setShown(false);
      void loadMine();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add the record. Try again.");
    } finally {
      setBusy(false);
    }
  }

  // Where every brick this devotee added stands, so they can track how many are printed and how many are not.
  const group = (r: Mine): "not_printed" | "waiting" | "approved" =>
    r.status === "sent" ? "approved" : r.status === "in_review" ? "waiting" : "not_printed";
  const count = (g: "not_printed" | "waiting" | "approved") => (mine ?? []).filter((r) => group(r) === g).length;
  const q = search.trim().toLowerCase();
  const qDigits = q.replace(/\D/g, "");
  const shown_rows = (mine ?? []).filter((r) => {
    if (show !== "all" && group(r) !== show) return false;
    if (!q) return true;
    return (
      [r.donor_name, r.honoree_name, r.receipt_number, r.crate].some((v) => (v ?? "").toLowerCase().includes(q)) ||
      (qDigits.length > 0 && (r.phone ?? "").replace(/\D/g, "").includes(qDigits))
    );
  });

  if (user && user.role !== "devotee") {
    return <Alert tone="info">This page is for devotees adding brick records. Use the Seva wall from the menu instead.</Alert>;
  }

  return (
    <div className="mx-auto max-w-[2400px]">
      <h1 className="mb-1 text-xl font-semibold text-ink">Add record</h1>
      <p className="mb-5 text-sm text-ink-muted">The name to print is what appears on the brick.</p>

      {added && <Alert tone="good">Added: {added}. You can add another below.</Alert>}
      {error && <Alert tone="danger">{error}</Alert>}

      <div className="mt-4 grid gap-4 rounded-panel border border-line-soft bg-surface p-5 shadow-raised sm:grid-cols-2">
        <Field label="Donor name" required error={shown && missing.donor_name ? "Enter the donor name." : undefined}>
          <Input value={f.donor_name} onChange={(e) => set({ donor_name: e.target.value })} invalid={shown && missing.donor_name} />
        </Field>
        <Field label="Donor phone number" required error={shown && missing.phone ? "Enter the 10-digit number." : undefined}>
          <Input inputMode="numeric" value={f.phone} onChange={(e) => set({ phone: e.target.value })} invalid={shown && missing.phone} />
        </Field>
        <Field label="Amount donated" required hint="Rs 1,500 is one brick" error={shown && missing.amount ? "Enter 1500 or more." : undefined}>
          <Input
            inputMode="numeric"
            value={f.amount}
            onChange={(e) => {
              set({ amount: e.target.value });
              setNames((cur) => fitNames(cur, Number(e.target.value)));
            }}
            invalid={shown && missing.amount}
          />
        </Field>
        <Field label="Donation receipt no." hint="Optional">
          <Input value={f.receipt_number} onChange={(e) => set({ receipt_number: e.target.value })} />
        </Field>
        <NamesField names={names} amount={amountNum} onChange={setNames} required hint="Exactly as it should appear on the brick" showErrors={shown} />
        <Field label="Donation date" hint="Optional">
          <Input type="date" value={f.donated_on} onChange={(e) => set({ donated_on: e.target.value })} />
        </Field>
        <Field label="Priority" hint="High is printed first">
          <Select value={f.priority} onChange={(v) => set({ priority: v })} ariaLabel="Priority">
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </Select>
        </Field>
        {/* Its own row under the fields: full width on a phone, a normal button at the right on a
            wider screen - never squeezed beside a field whose hint makes it taller. */}
        <div className="flex justify-end border-t border-line-soft pt-4 sm:col-span-2">
          <Button size="lg" icon="plus" loading={busy} onClick={() => void save()} className="w-full sm:w-auto sm:min-w-48">
            {busy ? "Adding…" : "Add record"}
          </Button>
        </div>
      </div>

      <h2 className="mb-2 mt-8 text-base font-semibold text-ink">Your records</h2>
      {mine && mine.length > 0 && (
        <div className="mb-3 max-w-sm">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search donor, name to print, number or receipt" aria-label="Search your records" />
        </div>
      )}
      {mine && mine.length > 0 && (
        <div className="mb-3 overflow-x-auto">
          <SegmentedControl
            options={[
              { value: "all", label: `All (${mine.length})` },
              { value: "not_printed", label: `Not printed (${count("not_printed")})` },
              { value: "waiting", label: `Printed, waiting for approval (${count("waiting")})` },
              { value: "approved", label: `Approved (${count("approved")})` },
            ]}
            value={show}
            onChange={(v) => setShow(v as typeof show)}
            solid
          />
        </div>
      )}
      <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => void onPicked(e.target.files?.[0])} />
      <TableShell>
        <Thead>
          <Th>Picture</Th>
          <Th>Donor</Th>
          <Th>Donor number</Th>
          <Th>Name to print</Th>
          <Th>Seva</Th>
          <Th align="right">Amount</Th>
          <Th>Receipt no.</Th>
          <Th>Added</Th>
          <Th>Status</Th>
          <Th>Crate</Th>
          <Th>WhatsApp</Th>
          <Th>Edit</Th>
        </Thead>
        <Tbody>
          {mine === null ? (
            <tr>
              <td colSpan={12} className="px-4 py-8 text-center text-sm text-ink-muted">Loading…</td>
            </tr>
          ) : shown_rows.length === 0 ? (
            <tr>
              <td colSpan={12}>
                <EmptyState
                  icon="box"
                  title={mine.length === 0 ? "No records yet" : "Nothing here"}
                  message={
                    mine.length === 0
                      ? "The bricks you add appear here. Those not printed yet come first, and each picture appears once the printer adds it."
                      : "None of your bricks are in this group."
                  }
                />
              </td>
            </tr>
          ) : (
            shown_rows.map((r) => {
              const st = standing(r);
              return (
                <tr key={r.ref}>
                  <Td>
                    {r.has_image ? (
                      <Thumb row={r} />
                    ) : r.status === "to_print" || r.status === "needs_reprint" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="upload"
                        loading={uploading === r.ref}
                        onClick={() => {
                          uploadFor.current = r.ref;
                          fileRef.current?.click();
                        }}
                      >
                        Upload
                      </Button>
                    ) : (
                      <span className="text-ink-faint">-</span>
                    )}
                  </Td>
                  <Td>{r.donor_name || "-"}</Td>
                  <Td className="tabular-nums">{r.phone || "-"}</Td>
                  <Td>{r.honoree_name || <span className="text-ink-faint">-</span>}</Td>
                  <Td>{KIND_WORDS[r.kind]}</Td>
                  <Td align="right">{currency(r.amount)}</Td>
                  <Td>{r.receipt_number || "-"}</Td>
                  <Td>{shortDate(r.created_at)}</Td>
                  <Td>
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </Td>
                  <Td className="tabular-nums">{r.crate || <span className="text-ink-faint">-</span>}</Td>
                  <Td>
                    <WhatsAppLink row={r} onShared={() => void loadMine()} />
                  </Td>
                  <Td>
                    {r.status === "sent" ? (
                      <span className="text-ink-faint">-</span>
                    ) : (
                      <Button size="sm" variant="secondary" icon="edit" onClick={() => setEditing(r)}>
                        Edit
                      </Button>
                    )}
                  </Td>
                </tr>
              );
            })
          )}
        </Tbody>
      </TableShell>
      {editing && <EditRecord row={editing} onClose={() => setEditing(null)} onSaved={() => void loadMine()} />}
    </div>
  );
}
