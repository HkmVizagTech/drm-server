"use client";

// How the call went: the buttons the whole call screen exists for, and the
// optional extras that ride along with them in one request.
//
// ONE TAP TO PICK, ONE TO CONFIRM
// A caller works through sixty of these in an hour, so an outcome is one tap
// (or one number key at a desk) - and, with "Ask before logging" on (the
// default), one more on the confirm that says exactly what is about to be
// saved. The pick is drawn as picked, so the caller can see what they hit
// before it is saved. Everything else - the note, the callback date, the
// promise, the amount - is optional and is sent WITH the outcome, never as a
// separate save after it, because separate saves are the ones that get skipped.
//
// THEY RANG ME
// A donor who did not answer at ten often rings back at four. That call is
// logged here like any other, with "They rang me" switched on, so the record
// says who rang whom - and "Donated now" with the amount is how money taken on
// that call is recorded.
//
// THE REMINDER BOX
// "I'll give on Govardhan Puja evening" is said DURING the call. If capturing it
// means hanging up, finding the lead again and opening a separate form, it gets
// captured maybe a third of the time. So it sits right under the outcomes and
// saves with the call.
//
// The form's state lives in useCallForm() rather than in the panel, so the
// call screen can read it for the keyboard shortcuts and clear it when the
// person on screen changes, without reaching into a child.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { istDayPlus, istInputToISO, istInstant, istWeekday } from "@/lib/format";
import { AlertPicker, Button, Card, Field, Icon, Input, SegmentedControl, Spinner, Toggle, textareaClass, type ButtonVariant, type IconName } from "@/components/ui";
import { ALERT_OPTIONS, DEFAULT_ALERTS } from "@/lib/reminders";
import { isClosingOutcome, retryWhen, type Disposition } from "@/lib/calling";

// Callback dates as buttons rather than a date picker. "Next week" said on the
// phone should not become four taps on a calendar.
const WHEN_PRESETS: { label: string; days: number }[] = [
  { label: "Tomorrow", days: 1 },
  { label: "In 3 days", days: 3 },
  { label: "Next week", days: 7 },
  { label: "In 2 weeks", days: 14 },
  { label: "Next month", days: 30 },
];

// 10am at the temple rather than the current time of day: a callback booked at
// 9pm should not come due at 9pm, and the day is the temple's day.
function atTenAm(daysFromNow: number): string {
  return istInstant(istDayPlus(daysFromNow), "10:00").toISOString();
}

// An IST wall-clock moment for <input type="datetime-local">, which refuses an
// ISO string with a zone on it.
function istInput(daysFromNow: number, hour: number): string {
  return `${istDayPlus(daysFromNow)}T${String(hour).padStart(2, "0")}:00`;
}

/** A quick-pick chip, a finger tall: these are tapped with a phone at the ear. */
function chipClass(on: boolean): string {
  return `inline-flex min-h-11 items-center gap-1 rounded-control border px-3 py-2 text-xs transition-colors ${
    on
      ? "border-brand-600 bg-brand-50 font-medium text-brand-800"
      : "border-line-strong bg-surface text-ink-muted hover:border-brand-400 hover:bg-sunken"
  }`;
}

// Colour by what the outcome MEANS. "Wrong number" technically got through,
// but painting it the encouraging green of "will donate" made the grid read
// wrong at a glance. Not red either: "please don't ring again" is an honest
// answer to record, not a destructive act.
const BAD_ENDINGS = ["not_interested", "invalid", "dnc"];
/** The icon and tile colour an answer wears in the list, like the coloured squares in the iPhone's Settings. */
function outcomeLook(d: Disposition): { icon: IconName; bg: string } {
  const k = d.slug.toLowerCase();
  if (/do_not_call|asked_not|dnc/.test(k)) return { icon: "prohibit", bg: "bg-danger" };
  if (/wrong|not_exist|invalid/.test(k)) return { icon: "alert", bg: "bg-orange-500" };
  if (/qr/.test(k)) return { icon: "qr", bg: "bg-indigo-500" };
  if (/donat|paid|gave/.test(k)) return { icon: "checkCircle", bg: "bg-brand-600" };
  if (/will_|pledge|promise/.test(k)) return { icon: "heart", bg: "bg-emerald-500" };
  if (/interest/.test(k) && !/not_/.test(k)) return { icon: "star", bg: "bg-amber-500" };
  if (/call_?back|later|follow/.test(k)) return { icon: "clock", bg: "bg-orange-500" };
  if (/not_interest|decline|refus/.test(k)) return { icon: "thumbsDown", bg: "bg-neutral-400" };
  if (/switch|off/.test(k)) return { icon: "power", bg: "bg-neutral-500" };
  if (/coverage|network/.test(k)) return { icon: "wifiSlash", bg: "bg-neutral-500" };
  if (/busy|unavailable/.test(k)) return { icon: "hourglass", bg: "bg-amber-500" };
  if (/no_answer|not_answer|missed/.test(k)) return { icon: "phoneX", bg: "bg-neutral-400" };
  return d.counts_connected ? { icon: "check", bg: "bg-brand-500" } : { icon: "phoneX", bg: "bg-neutral-400" };
}

function variantFor(d: Disposition): ButtonVariant {
  if (BAD_ENDINGS.includes(d.suggests_status ?? "")) return "secondary";
  return d.counts_connected ? "primary" : "secondary";
}

/** The one outcome that is never undone by accident: it takes two taps. */
const NEEDS_CONFIRM = (d: Disposition) => d.slug === "do_not_call" || d.suggests_status === "dnc";

export interface CallForm {
  note: string;
  setNote: (v: string) => void;
  followUp: string | null;
  setFollowUp: (v: string | null) => void;
  customDate: string;
  setCustomDate: (v: string) => void;
  duration: string;
  setDuration: (v: string) => void;
  showMore: boolean;
  setShowMore: (v: boolean) => void;
  remOpen: boolean;
  setRemOpen: (v: boolean) => void;
  remOccasion: string;
  setRemOccasion: (v: string) => void;
  remWhen: string;
  setRemWhen: (v: string) => void;
  remAmount: string;
  setRemAmount: (v: string) => void;
  remAlerts: number[];
  setRemAlerts: (v: number[]) => void;
  donatedAmount: string;
  setDonatedAmount: (v: string) => void;
  /** Sets the temple's own default alert times, once config has loaded. */
  setDefaultAlerts: (v: number[]) => void;
  reset: () => void;
  /** Everything optional about the call, shaped for POST /leads/:id/call. */
  payload: () => Record<string, unknown>;
}

export function useCallForm(): CallForm {
  const [note, setNote] = useState("");
  const [followUp, setFollowUp] = useState<string | null>(null);
  const [customDate, setCustomDate] = useState("");
  const [duration, setDuration] = useState("");
  const [showMore, setShowMore] = useState(false);
  const [remOpen, setRemOpen] = useState(false);
  const [remOccasion, setRemOccasion] = useState("");
  const [remWhen, setRemWhen] = useState("");
  const [remAmount, setRemAmount] = useState("");
  // The wider default until config arrives, so a caller who opens the box in
  // the first second after a refresh does not silently get something narrower.
  const defaults = useRef<number[]>(DEFAULT_ALERTS);
  const [remAlerts, setRemAlerts] = useState<number[]>(DEFAULT_ALERTS);
  // What they gave, when the outcome is that they gave. Without it a donation
  // taken on the call was recorded as a conversion worth nothing.
  const [donatedAmount, setDonatedAmount] = useState("");

  const setDefaultAlerts = useCallback((v: number[]) => {
    defaults.current = v;
    setRemAlerts(v);
  }, []);

  const reset = useCallback(() => {
    setNote("");
    setFollowUp(null);
    setCustomDate("");
    setDuration("");
    setShowMore(false);
    setRemOpen(false);
    setRemOccasion("");
    setRemWhen("");
    setRemAmount("");
    setRemAlerts(defaults.current);
    setDonatedAmount("");
  }, []);

  const payload = useCallback(
    () => ({
      note: note.trim() || undefined,
      duration_seconds: duration ? Number(duration) * 60 : undefined,
      // A bare date from the picker is read as UTC midnight by `new Date()`,
      // which landed callbacks at 05:30. 10am IST, as the chips book.
      next_follow_up_at: followUp ?? (customDate ? istInstant(customDate, "10:00").toISOString() : undefined),
      reminder: remWhen
        ? {
            occasion: remOccasion.trim() || undefined,
            due_at: istInputToISO(remWhen),
            expected_amount: remAmount ? Number(remAmount) : undefined,
            lead_times: remAlerts,
            note: note.trim() || undefined,
          }
        : undefined,
      donated_amount: donatedAmount ? Number(donatedAmount) : undefined,
    }),
    [note, duration, followUp, customDate, remWhen, remOccasion, remAmount, remAlerts, donatedAmount]
  );

  return {
    note, setNote, followUp, setFollowUp, customDate, setCustomDate, duration, setDuration,
    showMore, setShowMore, remOpen, setRemOpen, remOccasion, setRemOccasion, remWhen, setRemWhen,
    remAmount, setRemAmount, remAlerts, setRemAlerts, donatedAmount, setDonatedAmount,
    setDefaultAlerts, reset, payload,
  };
}

export function OutcomePanel({
  form,
  dispositions,
  keys,
  saving,
  onPick,
  askFirst,
  selected,
  confirm,
  inbound,
  onInboundChange,
  onLinkOther,
  shortcutsOn,
  onShortcutsChange,
  showKeys,
  noteRef,
  logged,
  after,
  retryAfterDays = 1,
}: {
  /** Settings' retry_after_days, for "We'll try them again tomorrow morning." */
  retryAfterDays?: number;
  form: CallForm;
  dispositions: Disposition[];
  /** slug -> number key. */
  keys: Map<string, number>;
  /** The slug being saved, so only that button spins. */
  saving: string | null;
  /** A tap (or key) on an outcome. The call screen decides whether that logs or asks first. */
  onPick: (d: Disposition) => void;
  /** "Ask before logging" is on: a tap picks, the confirm logs. */
  askFirst: boolean;
  /** The outcome picked and waiting on the confirm. */
  selected: string | null;
  /** The confirm bar, drawn right under the buttons (desk layout). */
  confirm?: ReactNode;
  /** "They rang me" - the call is logged as incoming. */
  inbound: boolean;
  onInboundChange: (on: boolean) => void;
  /** Opens "They gave from another number". */
  onLinkOther?: () => void;
  shortcutsOn: boolean;
  onShortcutsChange: (on: boolean) => void;
  /** Desk only: on a phone there is no keyboard to label. */
  showKeys: boolean;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  /** What was already logged for this person in this run (reached via Previous). */
  logged: string | null;
  /** The "Next person" button, when there is a next person. */
  after?: ReactNode;
}) {
  const connected = useMemo(() => dispositions.filter((d) => d.counts_connected), [dispositions]);
  const unanswered = useMemo(() => dispositions.filter((d) => !d.counts_connected), [dispositions]);

  // Two taps for "never call again", the second within a few seconds of the first.
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(null), 4000);
    return () => window.clearTimeout(t);
  }, [armed]);

  const tap = (d: Disposition) => {
    // With the confirm on, the confirm is the second tap - it already draws
    // "never call them" in red - so the old double-tap would be a third.
    if (!askFirst && NEEDS_CONFIRM(d) && armed !== d.slug) return setArmed(d.slug);
    setArmed(null);
    onPick(d);
  };

  // One answer, as a row in a list: a coloured icon, the words, and a tick once chosen.
  const row = (d: Disposition) => {
    const key = keys.get(d.slug);
    const confirming = armed === d.slug;
    const picked = selected === d.slug;
    const closing = isClosingOutcome(d);
    const look = outcomeLook(d);
    return (
      <button
        key={d.slug}
        type="button"
        disabled={saving !== null}
        onClick={() => tap(d)}
        aria-pressed={askFirst ? picked : undefined}
        data-outcome={d.slug}
        className={`flex min-h-[3.25rem] w-full items-center gap-3 px-4 py-2 text-left transition-colors disabled:cursor-default ${
          picked ? (closing ? "bg-danger-wash" : "bg-brand-50") : "hover:bg-sunken active:bg-neutral-100"
        } ${selected && !picked ? "opacity-60" : ""}`}
      >
        <span className={`grid h-8 w-8 flex-none place-items-center rounded-lg text-white ${confirming ? "bg-danger" : look.bg}`}>
          {saving === d.slug ? <Spinner size={16} /> : <Icon name={look.icon} size={18} weight="fill" />}
        </span>
        <span className={`min-w-0 flex-1 text-[1rem] leading-tight ${confirming || (picked && closing) ? "font-medium text-danger" : "text-ink"}`}>
          {confirming ? "Tap again to confirm" : d.label}
        </span>
        {showKeys && shortcutsOn && key && <kbd className="text-2xs font-normal text-ink-faint">{key}</kbd>}
        {picked ? (
          <Icon name="check" size={18} weight="bold" className={closing ? "text-danger" : "text-brand-600"} />
        ) : (
          <Icon name="chevronRight" size={15} className="text-ink-faint" />
        )}
      </button>
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex items-end justify-between gap-3 px-1">
        <div className="min-w-0">
          <h3 className="text-xl font-bold tracking-tight text-ink">How did it go?</h3>
          {logged && (
            <p className="mt-0.5 text-xs text-ink-muted">
              Saved: <span className="font-semibold text-ink">{logged}</span>
            </p>
          )}
        </div>
        {showKeys && (
          <div className="flex flex-none items-center gap-2">
            <span className="text-2xs text-ink-muted">Keys</span>
            <SegmentedControl
              size="sm"
              options={[
                { value: "on", label: "On" },
                { value: "off", label: "Off" },
              ]}
              value={shortcutsOn ? "on" : "off"}
              onChange={(v) => onShortcutsChange(v === "on")}
            />
          </div>
        )}
      </div>

      {after && <div>{after}</div>}

      {/* Who rang whom, and how much was given on this call - plain rows. Off for an ordinary call; on when
          the donor rang back - set already when the screen was opened with "They rang me". Amount is inline,
          not a dialog: somebody is on the line. Blank falls back to what the lead was expected to give. */}
      <Card padded={false} className="divide-y divide-line-soft overflow-hidden">
        <label className="flex min-h-[3.25rem] cursor-pointer items-center justify-between gap-3 px-4 py-2 text-[1rem]">
          <span className="flex min-w-0 items-center gap-3">
            <span className={`grid h-8 w-8 flex-none place-items-center rounded-lg text-white ${inbound ? "bg-sky-500" : "bg-neutral-400"}`}>
              <Icon name="phoneIncoming" size={18} weight="fill" />
            </span>
            <span className="text-ink">They called me</span>
          </span>
          <Toggle on={inbound} onChange={onInboundChange} label="They called me" />
        </label>
        <label htmlFor="donated-amount" className="flex min-h-[3.25rem] items-center justify-between gap-3 px-4 py-2 text-[1rem]">
          <span className="flex min-w-0 items-center gap-3">
            <span className="grid h-8 w-8 flex-none place-items-center rounded-lg bg-brand-600 text-white">
              <Icon name="rupee" size={18} weight="bold" />
            </span>
            <span className="text-ink">Amount given</span>
          </span>
          <input
            id="donated-amount"
            value={form.donatedAmount}
            onChange={(e) => form.setDonatedAmount(e.target.value.replace(/\D/g, ""))}
            placeholder="Optional"
            inputMode="numeric"
            className="w-32 bg-transparent text-right tabular-nums text-ink outline-none placeholder:text-ink-faint"
          />
        </label>
        {onLinkOther && (
          <button
            type="button"
            onClick={onLinkOther}
            className="flex min-h-[3.25rem] w-full items-center gap-3 px-4 py-2 text-left text-[1rem] text-brand-700 hover:bg-sunken"
          >
            <span className="grid h-8 w-8 flex-none place-items-center rounded-lg bg-neutral-400 text-white">
              <Icon name="link" size={18} weight="bold" />
            </span>
            <span className="flex-1">Gave from another number</span>
            <Icon name="chevronRight" size={15} className="text-ink-faint" />
          </button>
        )}
      </Card>

      <div>
        <p className="mb-1.5 px-4 text-[0.8125rem] font-medium text-ink-muted">Answered</p>
        <Card padded={false} className="divide-y divide-line-soft overflow-hidden">
          {connected.map((d) => row(d))}
        </Card>
      </div>

      <div>
        <p className="mb-1.5 px-4 text-[0.8125rem] font-medium text-ink-muted">Not answered</p>
        <Card padded={false} className="divide-y divide-line-soft overflow-hidden">
          {unanswered.map((d) => row(d))}
        </Card>
        <p className="mt-2 px-4 text-xs text-ink-muted">We&apos;ll try them again {retryWhen(retryAfterDays)}.</p>
      </div>

      {confirm}

      {/* ------------------------------------------------- the optional extras */}
      <Card className="space-y-3">
        {/* The raw element: the N shortcut focuses this through a ref and the
            Textarea component does not take one. Same classes either way. */}
        <textarea
          ref={noteRef}
          value={form.note}
          onChange={(e) => form.setNote(e.target.value)}
          rows={2}
          placeholder={showKeys ? "Note (optional) · N" : "Note (optional)"}
          className={`${textareaClass} resize-y`}
        />

        <div>
          <p className="mb-1.5 text-xs text-ink-muted">Follow-up:</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {WHEN_PRESETS.map((p) => {
              const iso = atTenAm(p.days);
              const active = form.followUp === iso;
              return (
                <button
                  key={p.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    form.setFollowUp(active ? null : iso);
                    form.setCustomDate("");
                  }}
                  className={chipClass(active)}
                >
                  {active && <Icon name="check" size={11} />}
                  {p.label}
                </button>
              );
            })}
            <div className="w-44">
              <Input
                type="date"
                value={form.customDate}
                onChange={(e) => {
                  form.setCustomDate(e.target.value);
                  form.setFollowUp(null);
                }}
                aria-label="Follow-up date"
                className="h-11"
              />
            </div>
          </div>
        </div>

        {form.remOpen ? (
          <div className="rounded-card border border-brand-200 bg-brand-50 p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-ink-soft">Promise</p>
              <Button
                size="sm"
                variant="ghost"
                icon="x"
                onClick={() => {
                  form.setRemOpen(false);
                  form.setRemWhen("");
                }}
              >
                Remove
              </Button>
            </div>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              <Input
                value={form.remOccasion}
                onChange={(e) => form.setRemOccasion(e.target.value)}
                placeholder="Occasion (e.g. Govardhan Puja)"
                aria-label="Occasion"
              />
              <Input
                type="datetime-local"
                value={form.remWhen}
                onChange={(e) => form.setRemWhen(e.target.value)}
                aria-label="Remind me on"
              />
              <Input
                value={form.remAmount}
                onChange={(e) => form.setRemAmount(e.target.value.replace(/\D/g, ""))}
                inputMode="numeric"
                placeholder="Amount"
                aria-label="Amount"
                className="tabular-nums"
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {[
                { label: "This evening 6pm", h: 18, d: 0 },
                { label: "Tomorrow 10am", h: 10, d: 1 },
                { label: "Saturday 10am", h: 10, d: (6 - istWeekday() + 7) % 7 || 7 },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => form.setRemWhen(istInput(p.d, p.h))}
                  className={chipClass(form.remWhen === istInput(p.d, p.h))}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="mt-2">
              <AlertPicker
                value={form.remAlerts}
                onChange={form.setRemAlerts}
                options={ALERT_OPTIONS}
                emptyWarning="No alert will be sent."
              />
            </div>
          </div>
        ) : (
          // A plain button: the label is a sentence and has to wrap at phone
          // width, which every <Button> (whitespace-nowrap) refuses to do.
          <button
            type="button"
            onClick={() => form.setRemOpen(true)}
            className="inline-flex min-h-11 items-center gap-1.5 text-left text-sm font-medium text-brand-700 underline-offset-2 hover:underline"
          >
            <Icon name="bell" size={14} className="flex-none" />
            <span>
              Add a promise
              {showKeys && <kbd className="ml-1 text-2xs text-ink-faint">R</kbd>}
            </span>
          </button>
        )}

        {form.showMore ? (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Minutes" htmlFor="call-minutes">
              <div className="w-28">
                <Input
                  id="call-minutes"
                  inputMode="numeric"
                  value={form.duration}
                  onChange={(e) => form.setDuration(e.target.value.replace(/\D/g, ""))}
                  className="tabular-nums"
                />
              </div>
            </Field>

          </div>
        ) : (
          <Button size="sm" variant="ghost" icon="clock" onClick={() => form.setShowMore(true)}>
            Add call time
          </Button>
        )}
      </Card>
    </div>
  );
}
