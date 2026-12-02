"use client";

// A donor's name anywhere on the Sankalpam page opens one sheet: their Sankalpam details first (gotram, the name
// the puja is done in, preacher, patron number, address, special days), then their giving profile - the same one
// a WhatsApp chat shows. One dialog for the whole page, opened from wherever a name is.

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { apiClient } from "@/lib/api";
import { MONTHS_LONG, sameName, type SankalpDonor } from "@/lib/sankalpam";
import { Button, Skeleton } from "@/components/ui";
import { DonorProfileDialog } from "@/components/whatsapp/donor-profile";

interface Who {
  id: string;
  name: string;
  phone: string | null;
}

const Ctx = createContext<(who: Who) => void>(() => undefined);

export const useDonorProfile = () => useContext(Ctx);

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-0.5 text-[0.9375rem] font-medium text-ink [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** What Sankalpam knows about the donor: the details a puja is done from. */
function SankalpDetails({ id, onEdit }: { id: string; onEdit?: () => void }) {
  const [d, setD] = useState<SankalpDonor | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    apiClient
      .get<{ donor: SankalpDonor }>(`/api/sankalpam/donors/${id}`)
      .then((r) => live && setD(r.donor))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [id]);

  if (failed) return null;
  if (!d) return <Skeleton className="h-40 w-full" />;

  const days = d.dates.filter((x) => x.active !== false);
  const other = d.sevak_name && !sameName(d.sevak_name, d.donor_name) ? d.sevak_name : null;

  return (
    <section className="rounded-card border border-line-soft bg-surface p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="text-[0.9375rem] font-semibold text-ink">Sankalpam details</h3>
        {onEdit && (
          <Button variant="secondary" size="sm" icon="edit" onClick={onEdit}>
            Edit
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Line label="Gotram">{d.gotram || <span className="font-normal text-warn">Not taken yet</span>}</Line>
        <Line label="Puja in the name of">{other ?? d.donor_name}</Line>
        <Line label="Preacher">{d.preacher ? (d.preacher_name ? `${d.preacher_name} (${d.preacher})` : d.preacher) : <span className="font-normal text-ink-faint">-</span>}</Line>
        <Line label="Patron no.">{d.patron_number || <span className="font-normal text-ink-faint">-</span>}</Line>
        {d.alt_phone && <Line label="Other mobile">{d.alt_phone}</Line>}
        {d.address && (
          <div className="col-span-2">
            <Line label="Address">{d.address}</Line>
          </div>
        )}
        {d.notes && (
          <div className="col-span-2">
            <Line label="Notes">{d.notes}</Line>
          </div>
        )}
      </dl>
      <div className="mt-3.5 border-t border-line-soft pt-3">
        <p className="mb-1.5 text-xs text-ink-muted">Special days</p>
        {days.length === 0 ? (
          <p className="text-sm text-warn">No special day yet.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {days.map((x, i) => (
              <li key={x.id ?? i} className="rounded-pill bg-brand-50 px-2.5 py-1 text-[0.8125rem] font-medium text-brand-800">
                {x.occasion} · {x.day} {MONTHS_LONG[x.month - 1]}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function DonorProfileProvider({ children, onEdit }: { children: ReactNode; onEdit?: (donorId: string) => void }) {
  const [who, setWho] = useState<Who | null>(null);
  return (
    <Ctx.Provider value={setWho}>
      {children}
      {who && (
        <DonorProfileDialog
          url={`/api/sankalpam/donors/${who.id}/profile`}
          name={who.name}
          phone={who.phone ?? "No mobile number"}
          onClose={() => setWho(null)}
          top={
            <SankalpDetails
              id={who.id}
              onEdit={
                onEdit
                  ? () => {
                      setWho(null);
                      onEdit(who.id);
                    }
                  : undefined
              }
            />
          }
        />
      )}
    </Ctx.Provider>
  );
}
