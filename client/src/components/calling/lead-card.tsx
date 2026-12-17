"use client";

// Who is about to be rung, and everything worth knowing before they answer.
//
// THE ORDER ON THE CARD IS THE ORDER OF THE CALL
// The number comes first and biggest, because on a phone the next thing the
// caller does is tap it. Then the two things that change the opening line -
// money they tried to give on a website this week, and anything they already
// promised - because "you were giving two thousand towards Annadan on Tuesday,
// did something go wrong?" is a warm call and "Hare Krishna, I am calling from
// the temple" is a cold one. History and the small print come last.
//
// Nothing here needs a second screen. A caller with a donor on the line has
// thirty seconds, and a detour to the full record costs most of them.

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { clockTime, currency, dueLabel, istYear, relativeDate, shortDate } from "@/lib/format";
import { Alert, Badge, Card, Icon, IconButton, LinkButton } from "@/components/ui";
import { DonationHistoryDialog } from "./donation-history";
import {
  callsHref,
  convertedViaLabel,
  formatPhone,
  telHref,
  whatsappHref,
  type CallLead,
  type RecentActivity,
} from "@/lib/calling";

/** The id of the name heading - focus moves here when a new person comes on screen. */
export const LEAD_HEADING_ID = "call-lead-name";

/** How the caller reached out, as far as this screen can know. */
export type DialVia = "call" | "alt" | "whatsapp" | "copy";

type BadgeTone = "neutral" | "good" | "warn" | "info" | "danger" | "brand";

/** crm_statuses.tone is a colour name chosen in Settings; this is what each one means here. */
export function statusTone(tone: string | null | undefined): BadgeTone {
  switch (tone) {
    case "emerald":
    case "green":
      return "good";
    case "amber":
    case "orange":
    case "yellow":
      return "warn";
    case "blue":
    case "sky":
    case "cyan":
      return "info";
    case "rose":
    case "red":
      return "danger";
    case "violet":
    case "purple":
      return "brand";
    default:
      return "neutral";
  }
}

/** "Tried to give ₹2,000 for Annadan on hkmv · 3 days ago". */
export function nearlyGaveLine(ng: NonNullable<CallLead["nearly_gave"]>): string {
  const amount = ng.amount ? ` ${currency(Number(ng.amount))}` : "";
  const purpose = ng.purpose ? ` for ${ng.purpose}` : "";
  return `Tried to give${amount}${purpose} · ${relativeDate(ng.attempted_at).toLowerCase()}`;
}

function activityLine(a: RecentActivity): string {
  if (a.kind === "call") {
    const what = a.disposition_label ?? a.disposition ?? "Called";
    return a.number_called ? `${what} · on other number ${formatPhone(a.number_called)}` : what;
  }
  if (a.kind === "status_change") return `Moved to ${a.to_value?.replace(/_/g, " ") ?? "a new stage"}`;
  if (a.kind === "follow_up") return a.to_value ? `Follow-up on ${shortDate(a.to_value)}` : "Follow-up removed";
  if (a.kind === "reminder") return a.to_value ? `Promise for ${shortDate(a.to_value)}` : "Promise added";
  if (a.kind === "whatsapp") return "Sent a link on WhatsApp";
  if (a.kind === "qr_share") return "Sent a QR on WhatsApp";
  if (a.kind === "assignment") return a.to_value ? "Assigned to a caller" : "Unassigned";
  if (a.kind === "import") return a.note && /^Started a donation/.test(a.note) ? "Nearly gave online" : "Added from a sheet";
  if (a.kind === "link_donation") return "Linked a donation";
  return "Note";
}

// The small round-cornered buttons under the big Call button: icon over label, like the iPhone's contact card.
const TILE =
  "flex h-16 min-w-0 flex-col items-center justify-center gap-1 rounded-2xl border border-line-soft bg-surface px-2 text-xs font-semibold text-brand-700 shadow-flat transition-colors hover:bg-sunken active:bg-neutral-100";

export function LeadCard({
  lead,
  outcomeLabel,
  onEdit,
  isTouch,
  onDial,
  onLinkOther,
  directions,
}: {
  lead: CallLead;
  /** Turns a disposition slug (last_outcome) into the words the office uses. */
  outcomeLabel: (slug: string) => string;
  onEdit: () => void;
  /** On a desk a tel: link often does nothing, so a copy button sits beside it. */
  isTouch: boolean;
  /** The caller reached for the phone - so leaving without an outcome can be questioned. */
  onDial?: (via: DialVia) => void;
  /** Opens "They gave from another number". */
  onLinkOther?: () => void;
  /** activity id -> inbound | outbound | missed, for history that came without it. */
  directions?: Record<string, string>;
}) {
  const [copied, setCopied] = useState(false);
  const [allHistory, setAllHistory] = useState(false);
  // Every gift, opened from "4 donations" under Given.
  const [giving, setGiving] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(lead.phone);
      onDial?.("copy");
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Blocked outside a secure context. The number is on screen to read.
    }
  }

  const given = Number(lead.donation_count ?? 0) > 0;
  const history = allHistory ? lead.recent_activities : lead.recent_activities.slice(0, 4);
  const dirOf = (a: RecentActivity) => a.direction ?? directions?.[a.id] ?? null;

  return (
    <div className="space-y-4">
      {/* ------------------------------------------------------------ who */}
      <div className="flex flex-col items-center px-1 pt-1 text-center">
        <span
          aria-hidden
          className="grid h-20 w-20 place-items-center rounded-full bg-gradient-to-br from-brand-400 to-brand-700 text-3xl font-semibold text-white shadow-raised"
        >
          {(lead.name?.trim()?.[0] ?? "?").toUpperCase()}
          {lead.name?.trim().split(/\s+/)[1]?.[0]?.toUpperCase() ?? ""}
        </span>
        <div className="mt-3 flex max-w-full items-start justify-center gap-1">
          {/* Focused (not scrolled to) when a new person comes on screen,
              so a screen reader announces who is next. */}
          <h2
            id={LEAD_HEADING_ID}
            tabIndex={-1}
            className="min-w-0 break-words text-[1.75rem] font-bold leading-tight tracking-tight text-ink outline-none"
          >
            {lead.name || "No name"}
          </h2>
          <IconButton name="edit" size="sm" label="Edit" onClick={onEdit} className="flex-none" />
        </div>
        <p className="mt-1 text-[0.9375rem] tabular-nums text-ink-muted">{formatPhone(lead.phone)}</p>
        <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
          {lead.status_label && <Badge tone={statusTone(lead.status_tone)}>{lead.status_label}</Badge>}
          {lead.call_attempts > 0 && (
            <Badge tone={lead.call_attempts >= 4 ? "warn" : "neutral"}>
              {lead.call_attempts} call{lead.call_attempts === 1 ? "" : "s"}
              {lead.calls_missed ? ` · ${lead.calls_missed} not answered` : ""}
              {lead.calls_in ? ` · rang back ${lead.calls_in === 1 ? "once" : `${lead.calls_in}×`}` : ""}
            </Badge>
          )}
          {lead.tags.includes("patron") && (
            <Badge tone="brand" icon="sparkle">
              Patron request
            </Badge>
          )}
          {lead.nearly_gave && (
            <Badge tone="warn" icon="sparkle">
              Nearly gave
            </Badge>
          )}
          {lead.converted_at && (
            <Badge tone="good" dot>
              Donated {lead.converted_amount ? currency(Number(lead.converted_amount)) : ""}
            </Badge>
          )}
        </div>
        <p className="mt-2 text-sm text-ink-muted">
          {[lead.city, lead.assigned_to_name ? `Caller: ${lead.assigned_to_name}` : "No caller", lead.email]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>

      {/* ------------------------------------------------------------ dial
          The one control on the screen that must never be missed or mis-tapped: full width, tall, first. */}
      <div className="space-y-2.5">
        <LinkButton
          href={telHref(lead.phone)}
          data-lead-id={lead.id}
          variant="primary"
          size="lg"
          icon="phone"
          className="h-14! w-full rounded-2xl! text-lg tabular-nums shadow-raised"
          onClick={() => onDial?.("call")}
        >
          Call {formatPhone(lead.phone)}
        </LinkButton>
        <div className="grid grid-flow-col auto-cols-fr gap-2.5">
          <a
            href={whatsappHref(lead.phone)}
            target="_blank"
            rel="noreferrer"
            onClick={() => onDial?.("whatsapp")}
            className={TILE}
          >
            <Icon name="message" size={21} />
            WhatsApp
          </a>
          {lead.alt_phone && (
            <>
              <a href={telHref(lead.alt_phone)} data-lead-id={lead.id} onClick={() => onDial?.("alt")} className={TILE}>
                <Icon name="phone" size={21} />
                <span>Call other number</span>
                <span className="tabular-nums font-normal text-ink-muted">{formatPhone(lead.alt_phone)}</span>
              </a>
              <a
                href={whatsappHref(lead.alt_phone)}
                target="_blank"
                rel="noreferrer"
                onClick={() => onDial?.("whatsapp")}
                className={TILE}
              >
                <Icon name="message" size={21} />
                <span>WhatsApp other</span>
              </a>
            </>
          )}
          {!isTouch && (
            <button type="button" onClick={() => void copy()} className={TILE} aria-label={copied ? "Copied" : "Copy number (C)"}>
              <Icon name={copied ? "check" : "copy"} size={21} />
              {copied ? "Copied" : "Copy number"}
            </button>
          )}
        </div>
      </div>

      {lead.do_not_call && (
        <Alert tone="danger" title="Do not call" className="mt-3 mb-0" />
      )}

      {/* Already given: so nobody chases a donor for money that has arrived.
          Logging the call is still allowed - they may have rung to say so. */}
      {lead.converted_at && (
        <Alert tone="good" title={`Already donated${lead.converted_amount ? ` ${currency(Number(lead.converted_amount))}` : ""} on ${shortDate(lead.converted_at)}`} className="mt-3 mb-0">
          {convertedViaLabel(lead.converted_via)}. No need to ask again.
        </Alert>
      )}

      {/* ---------------------------------------- what changes the opening */}
      {lead.nearly_gave && (
        <div className="mt-3 rounded-card border border-amber-200 bg-warn-wash px-3.5 py-2.5 text-sm text-amber-900">
          <p className="flex items-start gap-2 font-medium">
            <Icon name="sparkle" size={15} className="mt-0.5 flex-none text-warn" />
            {nearlyGaveLine(lead.nearly_gave)}. Payment failed.
          </p>
          {onLinkOther && !lead.converted_at && (
            // Often they finished it on a son's or spouse's phone. Said here,
            // where the caller reads about the failed payment.
            <button
              type="button"
              onClick={onLinkOther}
              className="mt-2 ml-6 inline-flex min-h-11 items-center gap-1.5 rounded-control border border-amber-300 bg-surface px-3 py-2 text-left text-sm font-medium text-amber-900 hover:bg-amber-50"
            >
              <Icon name="link" size={14} className="flex-none" />
              <span>Gave from another number</span>
            </button>
          )}
        </div>
      )}

      {lead.open_reminders.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {lead.open_reminders.map((r) => (
            <li
              key={r.id}
              className="flex items-start gap-2 rounded-card border border-brand-200 bg-brand-50 px-3.5 py-2.5 text-sm text-ink-soft"
            >
              <Icon name="bell" size={15} className="mt-0.5 flex-none text-brand-700" />
              <span className="min-w-0">
                <span className="font-medium text-ink">
                  Promised{r.expected_amount ? ` ${currency(Number(r.expected_amount))}` : ""}
                  {r.occasion ? ` at ${r.occasion}` : ""}
                </span>{" "}
                · due {shortDate(r.due_at)} ({dueLabel(r.due_at)})
                {r.title && !r.occasion && <span className="block text-xs text-ink-muted">{r.title}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}

      {/* ----------------------------------------------------- the facts */}
      <Card padded={false} className="overflow-hidden">
      <dl className="divide-y divide-line-soft text-[0.9375rem]">
        <Fact label="Last call">
          {lead.last_outcome ? (
            <>
              {outcomeLabel(lead.last_outcome)}
              <span className="text-ink-muted"> · {relativeDate(lead.last_contacted_at)}</span>
            </>
          ) : (
            "Never called"
          )}
        </Fact>
        <Fact label="Follow-up">
          {lead.next_follow_up_at ? (
            <span className={dueLabel(lead.next_follow_up_at).endsWith("late") ? "font-medium text-warn" : ""}>
              {shortDate(lead.next_follow_up_at)} · {dueLabel(lead.next_follow_up_at)}
            </span>
          ) : (
            "None"
          )}
        </Fact>
        <Fact label="Hoped for">
          {lead.expected_amount ? currency(Number(lead.expected_amount)) : "—"}
        </Fact>
        <Fact label="Given">
          {given ? (
            <>
              {currency(Number(lead.total_donated ?? 0))}
              <span className="text-ink-muted">
                {" "}
                ·{" "}
                <button
                  type="button"
                  onClick={() => setGiving(true)}
                  className="font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:decoration-brand-700"
                  title="See each donation: date, amount, seva and receipt"
                >
                  {lead.donation_count} donation{Number(lead.donation_count) === 1 ? "" : "s"}
                </button>{" "}
                · last {relativeDate(lead.last_donation_at).toLowerCase()}
              </span>
            </>
          ) : (
            "Nothing yet"
          )}
        </Fact>
        {lead.external_total_donated && Number(lead.external_total_donated) > 0 && (
          // From the office's own sheets, never added to anything DRM raised.
          <Fact label="Temple records" wide>
            {currency(Number(lead.external_total_donated))}
            {Number(lead.external_account_count) > 1 && (
              <span className="text-ink-muted"> · {lead.external_account_count} accounts</span>
            )}
            {lead.external_last_donation_at && (
              <span className="text-ink-muted"> · last in {istYear(lead.external_last_donation_at)}</span>
            )}
          </Fact>
        )}
        {lead.preacher_code && (
          // "Jagat Tarini Mataji gave us your name" is not a cold call.
          <Fact label="Known to" wide>
            {lead.preacher_name || lead.preacher_code}
          </Fact>
        )}
      </dl>
      </Card>

      {(lead.follow_up_note || lead.remarks) && (
        <div className="mt-3 space-y-1 text-sm">
          {lead.follow_up_note && (
            <p className="text-ink-soft">
              <span className="text-ink-muted">Follow-up note:</span> “{lead.follow_up_note}”
            </p>
          )}
          {lead.remarks && (
            <p className="text-ink-soft">
              <span className="text-ink-muted">Last note:</span> “{lead.remarks}”
            </p>
          )}
        </div>
      )}

      {lead.tags.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {lead.tags.map((t) => (
            <Badge key={t} icon="tag">
              {t}
            </Badge>
          ))}
        </div>
      )}

      {/* --------------------------------------------------- what happened
          Every call to them, by anyone: who rang, when, what came of it, and
          which way - "they rang" matters, because a donor who called back is
          not the same conversation as a fourth unanswered attempt. */}
      {lead.recent_activities.length > 0 && (
        <Card>
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <p className="text-sm font-semibold text-ink">Calls and notes</p>
            <Link
              href={callsHref(lead.id)}
              className="inline-flex min-h-8 items-center gap-1 text-xs font-medium text-brand-700 hover:underline"
            >
              See all calls
              <Icon name="arrowRight" size={12} />
            </Link>
          </div>
          <ol className="space-y-2.5">
            {history.map((a) => {
              const dir = a.kind === "call" ? dirOf(a) : null;
              return (
                <li key={a.id} className="flex gap-2.5 text-sm">
                  <span
                    className={`mt-1.5 h-2 w-2 flex-none rounded-full ${
                      a.kind === "call"
                        ? dir === "inbound"
                          ? "bg-info"
                          : a.connected
                          ? "bg-good"
                          : "bg-line-strong"
                        : a.kind === "link_donation"
                        ? "bg-good"
                        : "bg-brand-300"
                    }`}
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span className="font-medium text-ink">{activityLine(a)}</span>
                      {dir === "inbound" && (
                        <Badge tone="info" icon="phone">
                          They called
                        </Badge>
                      )}
                      {dir === "missed" && <Badge tone="warn">Missed call</Badge>}
                    </span>
                    <span className="block text-xs text-ink-muted">
                      {relativeDate(a.occurred_at)} {clockTime(a.occurred_at)}
                      {a.kind === "call"
                        ? ` · ${dir === "inbound" ? "answered by" : "called by"} ${a.user_name ?? "someone"}`
                        : a.user_name
                        ? ` · ${a.user_name}`
                        : ""}
                    </span>
                    {a.note && <span className="mt-0.5 block whitespace-pre-line break-words text-ink-soft">{a.note}</span>}
                  </span>
                </li>
              );
            })}
          </ol>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            {lead.recent_activities.length > 4 ? (
              <button
                type="button"
                onClick={() => setAllHistory((v) => !v)}
                className="min-h-8 text-xs font-medium text-brand-700 hover:underline"
              >
                {allHistory ? "Show less" : `Show ${lead.recent_activities.length - 4} more`}
              </button>
            ) : (
              <span />
            )}
            <Link
              href={`/leads/${lead.id}`}
              className="inline-flex min-h-8 items-center gap-1 text-xs font-medium text-brand-700 hover:underline"
            >
              Open lead
              <Icon name="arrowRight" size={12} />
            </Link>
          </div>
        </Card>
      )}
      {!lead.recent_activities.length && (
        <p className="mt-3 text-xs text-ink-muted">
          No calls yet.
          {lead.source_detail && <> From: {lead.source_detail}</>}{" "}
          <Link href={`/leads/${lead.id}`} className="font-medium text-brand-700 hover:underline">
            Open lead
          </Link>
        </p>
      )}
    {giving && <DonationHistoryDialog leadId={lead.id} name={lead.name ?? "Donor"} onClose={() => setGiving(false)} />}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-4 px-4 py-3">
      <dt className="flex-none text-ink-soft">{label}</dt>
      <dd className="min-w-0 break-words text-right text-ink">{children}</dd>
    </div>
  );
}
