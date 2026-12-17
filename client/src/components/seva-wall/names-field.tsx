"use client";

// The names to print on bricks. One brick is Rs 1,500, so the amount decides how many names a record can carry:
// Rs 3,000 allows two, and the "Add another brick" button is enabled only while the amount allows one more.

import { Button, Field, Input } from "@/components/ui";

export const BRICK_AMOUNT = 1500;
export const MAX_NAMES = 100;

/** How many names this amount allows (at least one). */
export const namesAllowed = (amount: number) =>
  Math.max(1, Math.min(MAX_NAMES, Math.floor((Number.isFinite(amount) ? amount : 0) / BRICK_AMOUNT)));

/** Keep the list within what the amount allows: drop the extra names when the amount is lowered. */
export const fitNames = (names: string[], amount: number) => names.slice(0, namesAllowed(amount));

export function NamesField({
  names,
  amount,
  onChange,
  label = "Name to print",
  hint,
  required,
  showErrors,
}: {
  names: string[];
  amount: number;
  onChange: (names: string[]) => void;
  label?: string;
  hint?: string;
  required?: boolean;
  showErrors?: boolean;
}) {
  const allowed = namesAllowed(amount);
  const canAdd = names.length < allowed;
  const set = (i: number, v: string) => onChange(names.map((x, j) => (j === i ? v : x)));
  const multi = names.length > 1;
  const rupees = (n: number) => `Rs ${Math.round(n).toLocaleString("en-IN")}`;

  return (
    <div className="space-y-3 sm:col-span-2">
      {names.map((n, i) => {
        const empty = !n.trim();
        const err = showErrors && empty && (required || multi) ? "Enter the name to print on the brick." : undefined;
        return (
          <div key={i} className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <Field label={multi ? `${label} ${i + 1}` : label} required={required || multi} hint={i === 0 ? hint : undefined} error={err}>
                <Input value={n} onChange={(e) => set(i, e.target.value)} invalid={!!err} />
              </Field>
            </div>
            {i > 0 && (
              <Button variant="secondary" onClick={() => onChange(names.filter((_, j) => j !== i))} aria-label={`Remove name ${i + 1}`}>
                Remove
              </Button>
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" icon="plus" disabled={!canAdd} onClick={() => onChange([...names, ""])}>
          Add another brick
        </Button>
        <p className="text-xs text-ink-muted">
          {amount >= BRICK_AMOUNT
            ? `${rupees(amount)} is for ${allowed} brick${allowed > 1 ? "s" : ""}: ${names.length} name${names.length > 1 ? "s" : ""} added${canAdd ? "" : allowed > 1 ? ", the most this amount allows" : ""}.`
            : `${rupees(BRICK_AMOUNT)} is one brick. Enter ${rupees(BRICK_AMOUNT * 2)} or more to add a second brick.`}
        </p>
      </div>
    </div>
  );
}
