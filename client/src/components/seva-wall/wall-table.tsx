"use client";

// The seva wall: the names that go on the temple's bricks, and each brick's
// journey from "to print" to "sent to the donor". One table component, three
// views, because the people using it do different jobs:
//
//   contact  "Seva wall"        bricks whose picture is uploaded. A caller (Manas)
//                               calls the donor, sends the picture on WhatsApp and
//                               records both - or sends a bad picture back.
//   print    "Bricks to print"  what still has to be printed or reprinted. The
//                               brick printer sees ONLY this, read-only, and
//                               uploads the picture; the row then leaves this table
//                               and lands on the Seva wall.
//   all      "All records"      everything, for the admin to oversee.
//
// Who may do what is decided by the server; what is shown here only mirrors it,
// so a button that would be refused is simply not drawn.

import { useCallback, useEffect, useRef, useState } from "react";
import { seedSessionState, useSessionState } from "@/lib/session-state";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { apiClient, isAbort } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { currency, dateTime, istDayPlus, istToday, number, shortDate } from "@/lib/format";
import {
  Alert,
  Badge,
  Card,
  Skeleton,
  Button,
  EmptyState,
  Field,
  Input,
  Modal,
  buttonClass,
  PageHeader,
  Pagination,
  SearchInput,
  Select,
  SkeletonRows,
  TableShell,
  Tabs,
  Tbody,
  Td,
  Textarea,
  Th,
  Thead,
} from "@/components/ui";
import { Icon } from "@/components/icons";
import { downloadSample, readSpreadsheet, SPREADSHEET_ACCEPT, type ParsedSheet } from "@/lib/spreadsheet";
import { toast } from "@/components/toast";
import { readBase64, shrink } from "@/lib/brick-picture";
import { NamesField, fitNames } from "@/components/seva-wall/names-field";

export type WallView = "contact" | "print" | "all";
type Kind = "brick" | "square" | "mandir";
type Priority = "high" | "medium" | "low";
type Status = "to_print" | "needs_reprint" | "in_review" | "sent";

interface Row {
  ref: string;
  /** The crate the printed brick is kept in, written by the printer after printing. */
  crate?: string | null;
  origin?: "donation" | "manual";
  donor_name: string | null;
  honoree_name: string | null;
  phone?: string | null;
  /** Set when a devotee added this brick: their name. A caller approves it instead of calling the donor. */
  devotee_name?: string | null;
  amount?: number;
  receipt_number?: string | null;
  kind: Kind;
  /** A brick whose seva was the Golden brick seva. */
  golden?: boolean;
  /** When the record was added to DRM. */
  added_at?: string;
  donated_at: string;
  priority: Priority;
  status: Status;
  review_note: string | null;
  reviewed_at?: string | null;
  called_at?: string | null;
  called_by_name?: string | null;
  /** The message and picture went out on WhatsApp. Separate from whether the donor was reached. */
  whatsapp_sent_at?: string | null;
  /** WhatsApp could not reach the donor (not on WhatsApp, or refused): the brick is on the "WhatsApp failed" tab. */
  whatsapp_failed_at?: string | null;
  whatsapp_failed_note?: string | null;
  call_attempts?: number;
  last_call_outcome?: "answered" | "no_answer" | null;
  last_call_note?: string | null;
  last_call_at?: string | null;
  /** YYYY-MM-DD: the day the caller said they would ring again. */
  follow_up_on?: string | null;
  sent_at?: string | null;
  sent_by_name?: string | null;
  has_image?: boolean;
  /** A picture that was sent back and is still kept while the brick is redone. */
  has_previous_image?: boolean;
  /** The printer asked a question about this brick and nobody has answered yet. */
  awaiting_reply?: boolean;
  /** Messages on the brick: why it was sent back, and what was said after. */
  message_count?: number;
  last_message_role?: string | null;
  uploaded_at?: string | null;
  /** The picture's own Cloudflare address. This is what the WhatsApp message carries. */
  image_url?: string | null;
  /** A DRM page showing the picture; only the fallback when the picture is not in Cloudflare. */
  share_url?: string | null;
}

interface Response {
  role: string;
  view: WallView;
  views: WallView[];
  rows: Row[];
  /** The devotees who have added bricks, for the "Added by" filter. */
  devotees?: { id: string; name: string }[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
  min_amount: number;
  counts: Partial<Record<"to_print" | "needs_reprint" | "uploaded" | "to_call" | "called" | "failed" | "sent" | "due" | "questions", number>>;
}

const KIND_LABEL: Record<Kind, string> = {
  brick: "Brick seva",
  square: "Square foot seva",
  mandir: "Mandir nirmana seva",
};
/** The seva as the table names it: a golden brick says so. */
const kindName = (r: { kind: Kind; golden?: boolean }) => (r.golden ? "Golden brick seva" : KIND_LABEL[r.kind]);
// Where a donor is invited to give again: the campaign page for the seva they gave to. Mandir nirmana has
// no page of its own yet, so its message carries no link.
const KIND_LINK: Partial<Record<Kind, string>> = {
  brick: "https://www.harekrishnavizag.org/brick-seva-campaign",
  square: "https://www.harekrishnavizag.org/sqft-seva-campaign",
};
const PRIORITY_TONE: Record<Priority, "danger" | "warn" | "neutral"> = { high: "danger", medium: "warn", low: "neutral" };
const MAX_BYTES = 5 * 1024 * 1024;

const VIEW_HREF: Record<WallView, string> = { contact: "/seva-wall", print: "/seva-wall/print", all: "/seva-wall/all" };

/** The tables a role may open, first one being where it belongs. The server enforces the same. */
function viewsFor(role: string): WallView[] {
  if (role === "brick_printer") return ["print"];
  if (role === "caller") return ["contact"];
  return ["contact", "print", "all"];
}

const TITLES: Record<WallView, { title: string; subtitle: string }> = {
  contact: {
    title: "Seva wall",
    subtitle:
      "Bricks whose picture is ready. Call the donor and log how it went (with a note and the day to call again), send the picture on WhatsApp, then mark it sent. A brick is done when the donor has been reached and the WhatsApp is sent. Bricks nobody has reached come first, then donors already called. A day you pick to call again reminds you in the notification bell.",
  },
  print: {
    title: "Bricks to print",
    subtitle:
      "Print the name on the brick, then upload its picture to check it. Bricks sent back for a reprint come first, then the most urgent, then the oldest. Not happy with a picture? Replace it until a caller starts on it.",
  },
  all: {
    title: "All records",
    subtitle: "Every donor of Mandir nirmana, Brick and Square foot seva who gave Rs 1,500 or more, at every stage.",
  },
};

/* ----------------------------------------------------------------- helpers */

/**
 * The name that goes ON the brick. When the donor gave in someone else's name (a
 * parent, a child), that name is printed; otherwise the donor's own.
 */
function printName(r: Row): string {
  return r.honoree_name || r.donor_name || "-";
}

const todayIST = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** "28 Oct" from a YYYY-MM-DD, without letting the browser's timezone shift the day. */
function dayLabel(ymd: string): string {
  return new Date(`${ymd}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function daysSince(iso: string): number {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));
}

function waiting(iso: string): string {
  const d = daysSince(iso);
  return d === 0 ? "today" : d === 1 ? "1 day" : `${d} days`;
}

export const WHATSAPP_PATH =
  "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z";

/**
 * The message the caller sees ready to send; they can edit it before pressing send.
 *
 * The temple's own wording, with the seva (Brick seva, Square foot seva, Mandir
 * nirmana seva) filled in from what this donor gave. The link is the donor's brick
 * picture's own link, so WhatsApp shows the picture, right after the thank-you.
 */
export function thanksMessage(r: Pick<Row, "donor_name" | "kind" | "image_url" | "share_url">, attached = false, contribute?: string | null): string {
  const lines = [
    "Hare Krishna,",
    "",
    r.donor_name ? `Dear ${r.donor_name},` : "Dear devotee,",
    "",
    `Thank you for your generous support towards our ${KIND_LABEL[r.kind]}. We are deeply grateful for your contribution to the construction of the Sri Srinivasa Govinda Temple.`,
  ];
  // The brick's page link first: its Open Graph tags make WhatsApp show the picture as a preview card under the
  // message. A bare image link often shows as plain text with no picture. The image's own link is the fallback.
  const link = r.share_url ?? r.image_url;
  // When DRM sends the picture itself it is right above this text, so there is no link to give.
  if (attached) lines.push("", "Here is a picture of your brick with your name printed.");
  else if (link) lines.push("", "Here is a picture of your brick with your name printed:", link);
  // `contribute`: undefined = the plain campaign page; a link = the sender's own tracked link; null = no invitation at
  // all (a devotee's message is only the thanks and the picture).
  const contributeLink = contribute === undefined ? KIND_LINK[r.kind] : contribute;
  if (contribute !== null) {
    lines.push(
      "",
      "Should it be convenient, we humbly invite you to offer a further contribution towards the Temple Construction Seva. Every offering, however small, becomes part of a sacred place of worship for generations to come."
    );
    if (contributeLink) lines.push("", `🙏 Contribute here: ${contributeLink}`);
  }
  lines.push(
    "",
    "Thank you once again for your kind support.",
    "",
    "With gratitude,",
    "Hare Krishna Movement",
    "Gambheeram, Visakhapatnam"
  );
  return lines.join("\n");
}

export function digitsOf(phone: string | null | undefined): string {
  const d = (phone ?? "").replace(/\D/g, "");
  return d.length === 10 ? `91${d}` : d;
}


/**
 * Asked every time the WhatsApp icon on a brick is pressed: send from DRM's chat (the temple's number, with the
 * brick's picture attached), or from the caller's own WhatsApp. Their own opens the donor's chat in WhatsApp
 * (the phone app, or WhatsApp Web / Desktop if they are signed in there) with the message typed; a message
 * opened this way cannot carry a picture itself, so it carries the picture's link.
 */
function WhereToSendDialog({ row, to, checking, contribute, onClose, onDrm }: { row: Row; to: string; checking: boolean; contribute?: string | null; onClose: () => void; onDrm: () => void }) {
  const text = thanksMessage(row, false, contribute);
  const donor = row.donor_name ?? "the donor";
  return (
    <Modal title={`Send the brick to ${donor}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-ink-soft">Where should this message go from?</p>
        <button
          type="button"
          onClick={onDrm}
          disabled={checking}
          className="flex w-full items-start gap-3 rounded-card border border-line-strong bg-surface p-3.5 text-left transition-colors hover:border-brand-300 hover:bg-brand-50 disabled:opacity-60"
        >
          <span className="mt-0.5 grid h-9 w-9 flex-none place-items-center rounded-full bg-brand-50 text-brand-700"><Icon name="message" size={18} /></span>
          <span className="min-w-0">
            <span className="block font-semibold text-ink">{checking ? "Opening…" : "Omni WhatsApp (the temple's number, from DRM)"}</span>
            <span className="mt-0.5 block text-ink-muted">Opens the chat in DRM with the brick picture attached, ready to send. If {donor} has not written in the last 24 hours, it uses the approved brick template.</span>
          </span>
        </button>
        <a
          href={`https://wa.me/${to}?text=${encodeURIComponent(text)}`}
          target="_blank"
          rel="noreferrer"
          onClick={onClose}
          className="flex w-full items-start gap-3 rounded-card border border-line-strong bg-surface p-3.5 text-left transition-colors hover:border-[#25D366] hover:bg-[#25D366]/10"
        >
          <span className="mt-0.5 grid h-9 w-9 flex-none place-items-center rounded-full bg-[#25D366]/15 text-[#25D366]">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d={WHATSAPP_PATH} /></svg>
          </span>
          <span className="min-w-0">
            <span className="block font-semibold text-ink">Normal WhatsApp (my own number)</span>
            <span className="mt-0.5 block text-ink-muted">Opens {donor}&apos;s chat in the WhatsApp you are signed in to, with the message typed. The picture goes as a link. After sending, tap <b>WhatsApp sent</b> on this brick.</span>
          </span>
        </a>
      </div>
    </Modal>
  );
}

/**
 * The donor has not written to the temple in the last 24 hours, so WhatsApp will not let the temple's
 * number send them a normal message. Said before anything is tried, with the caller's own WhatsApp ready.
 */
function CannotSendDialog({ row, to, contribute, onClose, onOpenChat }: { row: Row; to: string; contribute?: string | null; onClose: () => void; onOpenChat: () => void }) {
  const text = thanksMessage(row, false, contribute);
  return (
    <Modal
      title="This message cannot go from the temple's number"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={onOpenChat}>Open DRM chat (template)</Button>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <a href={`https://wa.me/${to}?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer" onClick={onClose} className={buttonClass("whatsapp", "md")}>
            Open in my WhatsApp
          </a>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
          {row.donor_name ?? "This donor"} has not written to the temple&apos;s WhatsApp in the last 24 hours. WhatsApp only lets the
          temple&apos;s number send them an approved template, so the picture and message cannot be sent from DRM.
        </p>
        <p className="text-ink-soft">
          Send it from your own WhatsApp instead: it opens with the message below, and the brick picture as a link. After sending, tap
          <b> WhatsApp sent</b> on this brick.
        </p>
        <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[#d9fdd3] p-3 font-sans text-[0.8125rem] leading-snug text-ink">{text}</pre>
      </div>
    </Modal>
  );
}

/** The IST days a "picture uploaded" choice covers ("" for none). */
function uploadedRange(choice: string, from: string, to: string): { from: string; to: string } {
  const today = istToday();
  if (choice === "today") return { from: today, to: today };
  if (choice === "yesterday") return { from: istDayPlus(-1), to: istDayPlus(-1) };
  if (choice === "7d") return { from: istDayPlus(-6), to: today };
  if (choice === "30d") return { from: istDayPlus(-29), to: today };
  if (choice === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  if (choice === "custom") return { from, to };
  return { from: "", to: "" };
}

/** Where the Seva wall hands the WhatsApp chat a brick to send (read once by app/whatsapp). */
export const WA_PREFILL_KEY = "drm.waPrefill";

/** The phone and WhatsApp icons: round, one tap each. */
function ContactIcons({ row }: { row: Row }) {
  const router = useRouter();
  const [checking, setChecking] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [choosing, setChoosing] = useState(false);
  // The contribution link for this send: a caller's own tracked link, or the plain page for an admin. Asked for
  // when the WhatsApp icon is pressed; if it cannot be had, the plain page stays (undefined).
  const [contribute, setContribute] = useState<string | null | undefined>(undefined);
  const [making, setMaking] = useState(false);
  const to = digitsOf(row.phone);
  // `template` is given when the donor has not written in 24 hours: the chat then opens on the approved
  // brick-picture template, with the donor's name and the seva filled in and the brick's picture attached.
  const openChat = (template?: { name: string; params: string[] }) => {
    try {
      sessionStorage.setItem(WA_PREFILL_KEY, JSON.stringify({ ref: row.ref, phone: to.slice(-10), message: thanksMessage(row, true, contribute), ...(template ? { template } : {}) }));
    } catch {
      /* the chat still opens; the caller attaches the picture by hand */
    }
    router.push(`/whatsapp?phone=${to.slice(-10)}`);
  };
  const openWhatsApp = async () => {
    setChecking(true);
    try {
      // The approved brick-picture template is used whenever the temple has one - Omni does not take a free-form
      // picture message, and a template works in and out of the 24 hours. Only without a template does it
      // fall back to the donor's 24-hour window, and then to the caller's own WhatsApp.
      const t = await apiClient.get<{ template: { name: string; paramCount: number } | null }>("/api/wa-chat/brick-template").catch(() => ({ template: null }));
      if (t.template && row.has_image) {
        const donor = (row.donor_name ?? "").trim() || "Devotee";
        openChat({ name: t.template.name, params: [donor, KIND_LABEL[row.kind]].slice(0, t.template.paramCount) });
      } else {
        const w = await apiClient.get<{ replied: boolean }>(`/api/wa-chat/window?phone=${to.slice(-10)}`);
        if (w.replied) openChat();
        else setBlocked(true);
      }
    } catch {
      setBlocked(true);
    } finally {
      setChecking(false);
      setChoosing(false);
    }
  };
  if (to.length < 10) return <span className="text-ink-faint">-</span>;
  const name = row.donor_name ?? "donor";
  const base =
    "inline-grid h-9 w-9 place-items-center rounded-control ring-1 ring-inset ring-line-soft transition-colors";
  return (
    <div className="flex items-center gap-2">
      <a
        href={`tel:+${to}`}
        // Make the donor a lead as the call starts: the phone app only keeps calls
        // (and their recordings) to numbers DRM knows.
        onClick={() => {
          apiClient.post(`/api/seva-wall/${row.ref}/call-start`, {}).catch(() => undefined);
        }}
        title={`Call ${name}`}
        aria-label={`Call ${name}`}
        className={`${base} text-brand-700 hover:bg-brand-50`}
      >
        <Icon name="phone" size={16} />
      </a>
      <button
        type="button"
        // First: has the donor written to the temple in the last 24 hours? Then the temple's number can send,
        // and DRM's chat opens with the brick picture and thank-you in the box. If not, WhatsApp would refuse
        // it, so the caller is told so and offered their own WhatsApp instead.
        disabled={making}
        onClick={async () => {
          setMaking(true);
          try {
            const r = await apiClient.post<{ url: string | null }>(`/api/seva-wall/${row.ref}/contribution-link`, {});
            setContribute(r.url);
          } catch {
            setContribute(undefined);
          } finally {
            setMaking(false);
            setChoosing(true);
          }
        }}
        title={`WhatsApp ${name} the brick picture and message`}
        aria-label={`WhatsApp ${name} the brick picture and message`}
        className={`${base} text-[#25D366] hover:bg-[#25D366]/10 disabled:opacity-50`}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
          <path d={WHATSAPP_PATH} />
        </svg>
      </button>
      {/* Every call to this donor and its recording - the same list a lead's calls are in. Seva wall donors
          are kept out of Leads, so this is where their calls are found. */}
      <Link
        href={`/calling/recordings?period=all&search=${to.slice(-10)}`}
        title={`Calls and recordings with ${name}`}
        aria-label={`Calls and recordings with ${name}`}
        className={`${base} text-ink-muted hover:bg-sunken hover:text-ink`}
      >
        <Icon name="mic" size={16} />
      </Link>
      {choosing && <WhereToSendDialog row={row} to={to} checking={checking} contribute={contribute} onClose={() => setChoosing(false)} onDrm={() => void openWhatsApp()} />}
      {blocked && <CannotSendDialog row={row} to={to} contribute={contribute} onClose={() => setBlocked(false)} onOpenChat={() => openChat()} />}
    </div>
  );
}

/** The uploaded picture. Fetched with the login token, which an <img src> cannot carry. */
function Picture({ row, previous = false }: { row: Row; previous?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    apiClient
      .getBlob(`/api/seva-wall/${row.ref}/image${previous ? "?which=previous" : ""}`)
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
    // A new upload for the same brick has a new timestamp: fetch it again.
  }, [row.ref, row.uploaded_at, previous]);

  if (failed) return <span className="text-xs text-ink-muted">Could not load</span>;
  if (!url) return <span className="inline-block h-14 w-14 shrink-0 animate-pulse rounded-control bg-sunken" />;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} title={previous ? "The picture that was sent back" : "View picture"} className="block shrink-0 rounded-control">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="Printed brick" className="h-14 w-14 min-w-14 max-w-none rounded-control object-cover ring-1 ring-line-soft" />
      </button>
      {open && (
        <Modal title={`${row.donor_name ?? "Brick"} - ${KIND_LABEL[row.kind]}${previous ? " (sent back)" : ""}`} onClose={() => setOpen(false)} wide>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt="Printed brick" className="mx-auto max-h-[70vh] w-auto rounded-control" />
        </Modal>
      )}
    </>
  );
}

/** Who is on which side of the conversation: the printer, or the people who review. */
const isPrinterRole = (role: string | null | undefined) => role === "brick_printer";

/** "Messages", with how many, and "New" when the other side spoke last. */
function MessagesButton({ row, viewer, onOpen }: { row: Row; viewer: string; onOpen: () => void }) {
  const n = row.message_count ?? 0;
  const last = row.last_message_role ?? null;
  const waiting = n > 0 && !!last && isPrinterRole(last) !== isPrinterRole(viewer);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex items-center gap-1 rounded-control text-xs font-medium text-brand-700 hover:underline"
    >
      <Icon name="message" size={13} />
      {row.awaiting_reply && !isPrinterRole(viewer) ? "Answer the printer" : n > 0 ? `Messages (${n})` : "Ask or note"}
      {waiting && <Badge tone="warn">New</Badge>}
    </button>
  );
}

interface Message {
  id: string;
  kind: "sent_back" | "message";
  note: string | null;
  at: string;
  by_name: string;
  by_role: string | null;
}

const ROLE_WORDS: Record<string, string> = { brick_printer: "Printer", caller: "Caller", admin: "Admin" };

/**
 * The conversation on one brick: why it was sent back, the printer's questions and
 * the answers. Nothing here is about the donor's phone or money.
 */
function Messages({ row, asking, onClose, onChanged }: { row: Row; asking: boolean; onClose: () => void; onChanged: () => void }) {
  const { user } = useAuth();
  const [list, setList] = useState<Message[] | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canWrite = user?.role === "admin" || user?.role === "caller" || user?.role === "brick_printer";

  useEffect(() => {
    let live = true;
    apiClient
      .get<{ messages: Message[] }>(`/api/seva-wall/${row.ref}/messages`)
      .then((r) => live && setList(r.messages))
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [row.ref]);

  async function send() {
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiClient.post<{ messages: Message[] }>(`/api/seva-wall/${row.ref}/messages`, { note: text.trim(), ask: asking });
      setList(r.messages);
      setText("");
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`${printName(row)} - ${KIND_LABEL[row.kind]}`} onClose={onClose}>
      <div className="space-y-3">
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="max-h-[45vh] space-y-2 overflow-y-auto pr-1">
          {!list && <p className="text-sm text-ink-muted">Loading…</p>}
          {list && !list.length && (
            <p className="py-3 text-center text-sm text-ink-muted">
              Nothing yet. Ask a question about this brick, or leave a note for the other side.
            </p>
          )}
          {list?.map((m) => {
            const mine = (m.by_role === "brick_printer") === (user?.role === "brick_printer");
            return (
              <div
                key={m.id}
                className={`rounded-control border px-3 py-2 text-sm ${
                  m.kind === "sent_back" ? "border-danger/40 bg-danger/5" : mine ? "border-brand-200 bg-brand-50" : "border-line-soft bg-sunken"
                }`}
              >
                <p className="mb-0.5 text-xs text-ink-muted">
                  <span className="font-medium text-ink">{m.by_name}</span>
                  {m.by_role && ROLE_WORDS[m.by_role] ? ` (${ROLE_WORDS[m.by_role]})` : ""} · {dateTime(m.at)}
                  {m.kind === "sent_back" ? " · sent it back" : ""}
                </p>
                <p className="whitespace-pre-wrap text-ink">{m.note}</p>
              </div>
            );
          })}
        </div>
        {asking && (row.status === "to_print" || row.status === "needs_reprint") && (
          <p className="text-xs text-ink-muted">
            Your question goes to the Seva wall, where a caller or the admin answers it. The answer appears here.
          </p>
        )}
        {canWrite && (
          <div className="space-y-2">
            <Textarea
              value={text}
              rows={2}
              maxLength={500}
              placeholder={
                asking
                  ? "Ask what is not clear, or tell them what you changed"
                  : "Answer the printer, or tell them what to check"
              }
              onChange={(e) => setText(e.target.value)}
            />
            <div className="flex justify-end">
              <Button icon="arrowRight" disabled={!text.trim()} loading={busy} onClick={() => void send()}>
                Send
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** The crate the printed brick is kept in. Not an open box on the row, so a number cannot land on the wrong brick by a
    stray tap: the printer (or an admin) presses "Set crate", checks the brick's name in the box that opens, and saves.
    Changing or removing a crate already set says what it was and asks again. */
function CrateCell({ row, editable, onSaved }: { row: Row; editable: boolean; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const saved = row.crate ?? "";
  return (
    <>
      <span className="inline-flex items-center gap-1.5">
        {saved ? <Badge tone="brand">Crate {saved}</Badge> : !editable && <span className="text-ink-faint">-</span>}
        {editable && (
          <Button size="xs" variant={saved ? "ghost" : "secondary"} onClick={() => setOpen(true)}>
            {saved ? "Change" : "Set crate"}
          </Button>
        )}
      </span>
      {open && <CrateDialog row={row} onClose={() => setOpen(false)} onSaved={onSaved} />}
    </>
  );
}

const CRATE_OK = /^[A-Za-z0-9][A-Za-z0-9 \-/]{0,19}$/;

function CrateDialog({ row, onClose, onSaved }: { row: Row; onClose: () => void; onSaved: () => void }) {
  const saved = row.crate ?? "";
  const [value, setValue] = useState(saved);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const next = value.trim().toUpperCase();
  const valid = next === "" || CRATE_OK.test(next);
  const changing = !!saved && next !== saved;

  async function save() {
    if (!valid || next === saved || (!next && !saved)) return;
    // Moving a brick out of a crate it is already in is asked twice: once here, once to confirm.
    if (changing && !confirming) {
      setConfirming(true);
      return;
    }
    setSaving(true);
    try {
      await apiClient.post(`/api/seva-wall/${row.ref}/crate`, { crate: next });
      toast.success(next ? `${printName(row)}: crate ${next}` : `${printName(row)}: crate removed`);
      onSaved();
      onClose();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={saved ? "Change the crate" : "Which crate is this brick in?"}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            variant={confirming ? "danger" : "primary"}
            loading={saving}
            disabled={!valid || next === saved || (!next && !saved)}
            onClick={() => void save()}
          >
            {confirming ? (next ? `Yes, move to crate ${next}` : "Yes, remove the crate") : "Save"}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="rounded-lg border border-line-soft bg-sunken/50 p-3">
          <p className="text-xs text-ink-muted">Brick</p>
          <p className="text-base font-semibold text-ink">{printName(row)}</p>
          {row.honoree_name && row.donor_name && row.honoree_name !== row.donor_name && (
            <p className="text-xs text-ink-muted">Donor: {row.donor_name}</p>
          )}
          <p className="mt-1 text-xs text-ink-muted">
            {KIND_LABEL[row.kind]}
            {saved ? ` · now in crate ${saved}` : " · no crate yet"}
          </p>
        </div>
        <label className="block">
          <span className="mb-1 block font-medium text-ink">Crate number</span>
          <input
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setConfirming(false);
            }}
            maxLength={20}
            inputMode="text"
            autoComplete="off"
            placeholder="e.g. 12"
            className="w-40 rounded-lg border border-line bg-surface px-3 py-2 text-base tabular-nums uppercase focus:border-brand-500 focus:outline-none"
          />
        </label>
        {!valid && <p className="text-xs text-red-700">Use letters and numbers only, e.g. 12 or A3.</p>}
        {confirming && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
            {next
              ? `This brick is in crate ${saved}. Move it to crate ${next}?`
              : `This brick is in crate ${saved}. Remove the crate number?`}
          </p>
        )}
        {saved && !confirming && (
          <p className="text-xs text-ink-muted">To take the crate number off, empty the box and save.</p>
        )}
      </form>
    </Modal>
  );
}

function StatusBadge({ row, waitingForReview = false }: { row: Row; waitingForReview?: boolean }) {
  switch (row.status) {
    case "to_print":
      return <Badge tone="neutral" dot>To print</Badge>;
    case "needs_reprint":
      return <Badge tone="danger" dot>Needs reprint</Badge>;
    case "in_review": {
      if (waitingForReview) return <Badge tone="info" dot>Waiting for review</Badge>;
      // Two separate facts, both shown: was the donor reached, and did the WhatsApp
      // go out. A caller can message a donor and still not get them on the phone.
      const reached = row.called_at ? (
        <Badge tone="good" dot>Answered</Badge>
      ) : row.last_call_outcome === "no_answer" ? (
        <Badge tone="warn" dot>
          Did not answer{(row.call_attempts ?? 0) > 1 ? ` (${row.call_attempts} tries)` : ""}
        </Badge>
      ) : (
        <Badge tone="warn" dot>Not called yet</Badge>
      );
      return (
        <span className="flex flex-wrap gap-1">
          {row.whatsapp_sent_at ? (
            <Badge tone="good" dot>WhatsApp sent</Badge>
          ) : row.whatsapp_failed_at ? (
            <span title={row.whatsapp_failed_note ?? undefined}>
              <Badge tone="danger" dot>WhatsApp failed</Badge>
            </span>
          ) : (
            <Badge tone="neutral" dot>WhatsApp not sent</Badge>
          )}
          {reached}
        </span>
      );
    }
    case "sent":
      return <Badge tone="good" dot>Done</Badge>;
  }
}

/* ---------------------------------------------------------------- the page */

export default function WallTable({ view }: { view: WallView }) {
  const { user } = useAuth();
  const router = useRouter();
  const role = user?.role ?? "";
  const allowed = viewsFor(role).includes(view);
  const isAdmin = role === "admin";
  const isPrinter = role === "brick_printer";
  const canContact = role === "admin" || role === "caller";
  const canUpload = role === "admin" || role === "brick_printer";

  // Kept for the browser tab, per table (see lib/session-state.ts).
  const [stage, setStage] = useSessionState(`wall:${view}:stage`, "");
  const [kind, setKind] = useSessionState(`wall:${view}:kind`, "");
  const [priority, setPriority] = useSessionState(`wall:${view}:priority`, "");
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  // When the picture was uploaded: "" any time, or a preset / custom range of IST days.
  const [uploaded, setUploaded] = useSessionState(`wall:${view}:uploaded`, "");
  const [upFrom, setUpFrom] = useSessionState(`wall:${view}:upFrom`, "");
  const [upTo, setUpTo] = useSessionState(`wall:${view}:upTo`, "");
  // The day the donation was made: the same choices.
  const [donated, setDonated] = useSessionState(`wall:${view}:donated`, "");
  const [doFrom, setDoFrom] = useSessionState(`wall:${view}:doFrom`, "");
  const [doTo, setDoTo] = useSessionState(`wall:${view}:doTo`, "");
  // The day the record was added to DRM (shown on every row), and the order: "" the table's own, "new" or "old".
  const [added, setAdded] = useSessionState(`wall:${view}:added`, "");
  const [adFrom, setAdFrom] = useSessionState(`wall:${view}:adFrom`, "");
  const [adTo, setAdTo] = useSessionState(`wall:${view}:adTo`, "");
  const [sort, setSort] = useSessionState(`wall:${view}:sort`, "");
  // "": every brick; "any": only bricks a devotee added; otherwise one devotee's id.
  const [devotee, setDevotee] = useSessionState(`wall:${view}:devotee`, "");
  // A notification opens this page as /seva-wall?search=<phone>, so the brick it is
  // about is already there. Read once; nothing renders until the person is known,
  // so the server's empty first render cannot disagree with this.
  const fromLink = typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("search") ?? "";
  // A link's search wins over a saved one, once.
  useState(() => {
    if (fromLink) {
      seedSessionState(`wall:${view}:search`, fromLink);
      seedSessionState(`wall:${view}:query`, fromLink.trim());
      seedSessionState(`wall:${view}:page`, 1);
    }
    return 0;
  });
  const [search, setSearch] = useSessionState(`wall:${view}:search`, "");
  const [query, setQuery] = useSessionState(`wall:${view}:query`, "");
  const [page, setPage] = useSessionState(`wall:${view}:page`, 1);
  const [data, setData] = useState<Response | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [sendingBack, setSendingBack] = useState<Row | null>(null);
  const [logging, setLogging] = useState<Row | null>(null);
  const [talking, setTalking] = useState<Row | null>(null);
  // A note the printer adds as the new picture goes in: it reaches the callers as a message.
  const [uploadNote, setUploadNote] = useState("");
  // A picture chosen but not yet sent: shown for checking first.
  const [pending, setPending] = useState<{ row: Row; file: File; url: string } | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // The same, but straight from the phone's camera.
  const cameraRef = useRef<HTMLInputElement>(null);
  // Upload was tapped: asking whether to take a photo or pick one from the gallery.
  const [choosing, setChoosing] = useState(false);
  const target = useRef<string | null>(null);
  const targetRow = useRef<Row | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!role || !allowed) return;
      const qs = new URLSearchParams({ view, page: String(page), limit: "25" });
      if (stage) qs.set("stage", stage);
      if (kind) qs.set("kind", kind);
      if (priority) qs.set("priority", priority);
      if (devotee) qs.set("devotee", devotee);
      if (query) qs.set("search", query);
      const range = uploadedRange(uploaded, upFrom, upTo);
      if (range.from) qs.set("uploaded_from", range.from);
      if (range.to) qs.set("uploaded_to", range.to);
      const dRange = uploadedRange(donated, doFrom, doTo);
      if (dRange.from) qs.set("donated_from", dRange.from);
      if (dRange.to) qs.set("donated_to", dRange.to);
      const aRange = uploadedRange(added, adFrom, adTo);
      if (aRange.from) qs.set("added_from", aRange.from);
      if (aRange.to) qs.set("added_to", aRange.to);
      if (sort) qs.set("sort", sort);
      try {
        setData(await apiClient.get<Response>(`/api/seva-wall?${qs}`, { signal }));
        setError(null);
      } catch (e) {
        if (isAbort(e)) return;
        setError((e as Error).message);
      }
    },
    [role, allowed, view, stage, kind, priority, devotee, query, page, uploaded, upFrom, upTo, donated, doFrom, doTo, added, adFrom, adTo, sort]
  );

  useEffect(() => {
    const c = new AbortController();
    void load(c.signal);
    return () => c.abort();
  }, [load]);

  // Somebody opened a table that is not theirs (a printer on the Seva wall, a
  // caller on the print list): take them to their own.
  useEffect(() => {
    if (role && !allowed) router.replace(VIEW_HREF[viewsFor(role)[0]]);
  }, [role, allowed, router]);

  /** Run one action on one row, then refresh the table. */
  async function act(ref: string, path: string, body: unknown, done: string) {
    setBusy(ref);
    try {
      await apiClient.post(`/api/seva-wall/${ref}/${path}`, body ?? {});
      toast.success(done);
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  // Approve a devotee's brick; the server then sends the devotee the picture on WhatsApp.
  async function approve(row: Row) {
    setBusy(row.ref);
    try {
      const r = await apiClient.post<{ whatsapp?: "sent" | "not_configured" | "failed" }>(`/api/seva-wall/${row.ref}/approve`, {});
      if (r.whatsapp === "sent") toast.success(`Approved - ${row.devotee_name ?? "the devotee"} was sent the picture on WhatsApp`);
      else toast.success("Approved. The WhatsApp to the devotee could not be sent - they can still see it in their table.");
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function deleteRow() {
    if (!deleting) return;
    setDeletingBusy(true);
    try {
      await apiClient.delete(`/api/seva-wall/${deleting.ref}`);
      toast.success("Record deleted");
      setDeleting(null);
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setDeletingBusy(false);
    }
  }

  async function setRowPriority(ref: string, value: string) {
    try {
      await apiClient.patch(`/api/seva-wall/${ref}`, { priority: value });
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  function pickFile(row: Row) {
    target.current = row.ref;
    targetRow.current = row;
    setChoosing(true);
  }

  /** A file was chosen: check it, then show it for a look before anything is sent. */
  async function onFile(picked: File | undefined) {
    const row = targetRow.current;
    if (fileRef.current) fileRef.current.value = "";
    if (cameraRef.current) cameraRef.current.value = "";
    if (!picked || !row) return;
    if (!/^image\/(jpeg|png|webp)$/.test(picked.type)) return toast.error("Use a JPG, PNG or WebP picture.");
    // Shrunk first, so the preview shows exactly what will be stored and sent.
    const file = await shrink(picked);
    if (file.size > MAX_BYTES) return toast.error("That picture is over 5 MB. Use a smaller one.");
    setPending((p) => {
      if (p) URL.revokeObjectURL(p.url);
      return { row, file, url: URL.createObjectURL(file) };
    });
  }

  function closePreview() {
    setUploadNote("");
    setPending((p) => {
      if (p) URL.revokeObjectURL(p.url);
      return null;
    });
  }

  async function confirmUpload() {
    if (!pending) return;
    const { row, file } = pending;
    setBusy(row.ref);
    try {
      const r = await apiClient.post<{ replaced?: boolean }>(`/api/seva-wall/${row.ref}/image`, {
        mime: file.type,
        base64: await readBase64(file),
      });
      if (uploadNote.trim()) {
        await apiClient.post(`/api/seva-wall/${row.ref}/messages`, { note: uploadNote.trim() }).catch(() => {
          toast.error("The picture went in, but your note did not. Add it from Messages.");
        });
      }
      toast.success(
        r.replaced ? "Picture replaced" : "Picture uploaded",
        r.replaced ? "The old picture was deleted." : "It has moved to the Seva wall for review."
      );
      closePreview();
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (!role || !allowed) return null;

  const counts = data?.counts ?? {};
  const { title, subtitle } = TITLES[view];
  const showMoney = !isPrinter; // phone, amount and receipt are not the printer's to see
  const cols = (view === "print" ? (isPrinter ? 7 : 9) : view === "contact" ? 10 : 11) + 2; // + Crate, Picture uploaded

  const stageTabs = [
    { key: "", label: "All", count: (counts.to_call ?? 0) + (counts.called ?? 0) + (counts.failed ?? 0) + (counts.sent ?? 0) },
    { key: "to_call", label: "Not reached yet", count: counts.to_call ?? 0 },
    { key: "called", label: "Called - not sent", count: counts.called ?? 0 },
    { key: "failed", label: "WhatsApp failed", count: counts.failed ?? 0 },
    { key: "sent", label: "Done", count: counts.sent ?? 0 },
  ];

  // The same three pieces of a brick's row, used by the laptop's table and the phone's cards.
  const statusBlock = (r: Row) => (
    <>
                    <StatusBadge row={r} waitingForReview={isPrinter} />
                    {r.awaiting_reply && (
                      <span className="mt-1 block">
                        <Badge tone="warn" dot>
                          {isPrinter ? "Waiting for the caller's answer" : "Printer asked a question"}
                        </Badge>
                      </span>
                    )}
                    {r.status === "needs_reprint" && r.review_note && (
                      <span className="mt-1 block max-w-xs text-xs text-danger">
                        Sent back: {r.review_note}
                        {r.reviewed_at ? ` (${shortDate(r.reviewed_at)})` : ""}
                      </span>
                    )}
                    {(isPrinter || role === "admin" || role === "caller") && (
                      <span className="mt-1 block">
                        <MessagesButton row={r} viewer={role ?? ""} onOpen={() => setTalking(r)} />
                      </span>
                    )}
                    {isAdmin && (
                      <span className="mt-1 block">
                        <button type="button" className="text-xs font-medium text-danger hover:underline" onClick={() => setDeleting(r)}>Delete record</button>
                      </span>
                    )}
                    {r.status === "in_review" && r.called_at && r.called_by_name && (
                      <span className="mt-1 block text-xs text-ink-muted">Called by {r.called_by_name}</span>
                    )}
                    {/* What the donor said when they answered: kept on the row while it is open
                        and shown beside "Done" once it is finished. */}
                    {(r.status === "in_review" || r.status === "sent") && view !== "print" && r.last_call_note && (
                      <span className="mt-1 block max-w-xs text-xs text-ink-soft">"{r.last_call_note}"</span>
                    )}
                    {r.status === "in_review" && view !== "print" && r.follow_up_on && (
                      <span className="mt-1 block">
                        <Badge tone="info" icon="calendar">
                          {r.follow_up_on <= todayIST() ? "Call again today" : `Call again ${dayLabel(r.follow_up_on)}`}
                        </Badge>
                      </span>
                    )}
                    {r.status === "sent" && (
                      <span className="mt-1 block text-xs text-ink-muted">
                        {r.sent_by_name ? `by ${r.sent_by_name}` : ""}
                        {r.sent_at ? ` ${shortDate(r.sent_at)}` : ""}
                      </span>
                    )}
    </>
  );
  const updateBlock = (r: Row) => (
    <>
                      {r.status === "in_review" && r.devotee_name ? (
                        // A devotee's brick: the devotee shares it with their donor, so the caller reviews the
                        // picture and approves it (the devotee is then sent it on WhatsApp) or sends it back.
                        <div className="flex flex-wrap items-center gap-2">
                          <Button size="xs" variant="primary" icon="check" loading={busy === r.ref} onClick={() => void approve(r)}>
                            Approve
                          </Button>
                          <Button size="xs" variant="ghost" icon="arrowLeft" onClick={() => setSendingBack(r)}>
                            Send back
                          </Button>
                        </div>
                      ) : r.status === "in_review" ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button size="xs" variant="secondary" icon="check" onClick={() => setLogging(r)}>
                            Answered
                          </Button>
                          {/* Once the WhatsApp has gone out, the only thing left to record is the
                              donor answering - so that is the only button. */}
                          {!r.whatsapp_sent_at && r.whatsapp_failed_at && (
                            <>
                              {/* WhatsApp could not reach this donor: work it another way, or try WhatsApp again. */}
                              <Button
                                size="xs"
                                variant="whatsapp"
                                loading={busy === r.ref}
                                onClick={() => void act(r.ref, "mark-sent", {}, "Marked: sent another way")}
                              >
                                Sent another way
                              </Button>
                              <Button
                                size="xs"
                                variant="ghost"
                                icon="refresh"
                                loading={busy === r.ref}
                                onClick={() => void act(r.ref, "whatsapp-retry", {}, "Back in the list - try WhatsApp again")}
                              >
                                Try WhatsApp again
                              </Button>
                            </>
                          )}
                          {!r.whatsapp_sent_at && !r.whatsapp_failed_at && (
                            <>
                              <Button
                                size="xs"
                                variant="ghost"
                                icon="phoneMissed"
                                loading={busy === r.ref}
                                onClick={() => void act(r.ref, "call", { outcome: "no_answer" }, "Marked: not answered")}
                              >
                                Not answered
                              </Button>
                              <Button
                                size="xs"
                                variant="whatsapp"
                                loading={busy === r.ref}
                                onClick={() => void act(r.ref, "mark-sent", {}, "Marked: WhatsApp sent")}
                              >
                                WhatsApp sent
                              </Button>
                              <Button
                                size="xs"
                                variant="ghost"
                                icon="xCircle"
                                loading={busy === r.ref}
                                onClick={() => void act(r.ref, "whatsapp-failed", {}, "Moved to WhatsApp failed")}
                              >
                                Not on WhatsApp
                              </Button>
                            </>
                          )}
                          <Button size="xs" variant="ghost" icon="arrowLeft" onClick={() => setSendingBack(r)}>
                            Send back
                          </Button>
                        </div>
                      ) : r.awaiting_reply ? (
                        <Button size="xs" variant="primary" icon="message" onClick={() => setTalking(r)}>
                          Answer the printer
                        </Button>
                      ) : (
                        <Badge tone="good" icon="checkCircle">Done</Badge>
                      )}
    </>
  );
  const uploadBlock = (r: Row) => (
    <>
                      {r.status === "to_print" || r.status === "needs_reprint" ? (
                        <div className="flex items-center gap-3">
                          {/* The picture that was sent back, so what to fix can be seen next to why. */}
                          {r.status === "needs_reprint" && r.has_previous_image && (
                            <div className="text-center">
                              <Picture row={r} previous />
                              <span className="mt-0.5 block text-[0.6875rem] text-ink-muted">Sent back</span>
                            </div>
                          )}
                          <Button
                            size="sm"
                            variant={r.status === "needs_reprint" ? "primary" : "secondary"}
                            icon="upload"
                            loading={busy === r.ref}
                            onClick={() => pickFile(r)}
                          >
                            {r.status === "needs_reprint" ? "Upload new picture" : "Upload"}
                          </Button>
                        </div>
                      ) : r.status === "in_review" && !r.called_at ? (
                        <div className="flex items-center gap-3">
                          {r.has_image && <Picture row={r} />}
                          <Button size="xs" variant="secondary" icon="refresh" loading={busy === r.ref} onClick={() => pickFile(r)}>
                            Replace picture
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-3">
                          {r.has_image && <Picture row={r} />}
                          <span className="text-ink-faint">Uploaded</span>
                        </div>
                      )}
    </>
  );

  /** A phone's view of one brick: who and what first, then where it stands, then the one thing to do next. */
  const brickCard = (r: Row) => (
    <Card key={r.ref} padded={false} className={`overflow-hidden ${r.status === "needs_reprint" && view === "print" ? "ring-1 ring-danger/40" : ""}`}>
      <div className="flex items-start gap-3 p-4">
        {r.has_image ? (
          <div className="flex-none">
            <Picture row={r} />
          </div>
        ) : (
          <span className="grid h-12 w-12 flex-none place-items-center rounded-xl bg-neutral-100 text-ink-muted">
            <Icon name="box" size={22} weight="fill" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="text-[1.0625rem] font-semibold leading-snug text-ink [overflow-wrap:anywhere]">
            {view === "print" ? printName(r) : r.donor_name || "-"}
          </p>
          {view === "print" && r.honoree_name && r.donor_name && <p className="mt-0.5 text-[0.8125rem] text-ink-muted">Donor: {r.donor_name}</p>}
          {view !== "print" && r.honoree_name && <p className="mt-0.5 text-[0.8125rem] text-ink-muted">For {r.honoree_name}</p>}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <Badge tone="brand">{kindName(r)}</Badge>
            {showMoney && r.amount != null && <span className="text-[0.875rem] font-semibold tabular-nums text-ink">{currency(r.amount)}</span>}
            <span className="text-[0.8125rem] text-ink-muted">
              Added {shortDate(r.added_at ?? r.donated_at)}
              {view === "print" && isPrinter ? ` · waiting ${waiting(r.donated_at)}` : ""}
            </span>
            {r.uploaded_at && <span className="text-[0.8125rem] text-ink-muted">Uploaded {dateTime(r.uploaded_at)}</span>}
            {r.origin === "manual" && <AddedBy row={r} isAdmin={isAdmin} onChanged={() => void load()} />}
          </div>
          {(canUpload || r.crate) && (
            <div className="mt-1.5 flex items-center gap-2 text-[0.8125rem] text-ink-muted">
              <CrateCell row={r} editable={canUpload} onSaved={() => void load()} />
            </div>
          )}
          {showMoney && (r.phone || r.receipt_number) && (
            <p className="mt-1.5 text-[0.8125rem] text-ink-muted">
              {r.phone && <span className="tabular-nums">{r.phone}</span>}
              {r.phone && r.receipt_number && " · "}
              {r.receipt_number && <span className="font-mono text-xs">{r.receipt_number}</span>}
            </p>
          )}
        </div>
        {view !== "contact" &&
          (isAdmin ? (
            <Select
              value={r.priority}
              onChange={(v) => void setRowPriority(r.ref, v)}
              ariaLabel={`Priority for ${r.donor_name ?? "record"}`}
              className="w-[7.5rem] flex-none"
            >
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </Select>
          ) : (
            <Badge tone={PRIORITY_TONE[r.priority]}>{r.priority[0].toUpperCase() + r.priority.slice(1)}</Badge>
          ))}
      </div>
      <div className="border-t border-line-soft bg-sunken/50 px-4 py-3">{statusBlock(r)}</div>
      {view === "contact" && canContact && (
        <div className="space-y-2.5 border-t border-line-soft px-4 py-3">
          <ContactIcons row={r} />
          {updateBlock(r)}
        </div>
      )}
      {view !== "contact" && canUpload && <div className="border-t border-line-soft px-4 py-3">{uploadBlock(r)}</div>}
    </Card>
  );

  return (
    <div>
      <PageHeader
        title={title}
        subtitle={subtitle}
        actions={
          isAdmin ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" icon="upload" onClick={() => setBulk(true)}>
                Bulk upload
              </Button>
              <Button icon="plus" onClick={() => setAdding(true)}>
                Add record
              </Button>
            </div>
          ) : undefined
        }
      />

      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        onChange={(e) => void onFile(e.target.files?.[0])}
      />
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => void onFile(e.target.files?.[0])}
      />
      {choosing && (
        <Modal title="Add the picture" onClose={() => setChoosing(false)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Button
              icon="camera"
              className="h-14"
              onClick={() => {
                setChoosing(false);
                cameraRef.current?.click();
              }}
            >
              Take a photo
            </Button>
            <Button
              variant="secondary"
              icon="image"
              className="h-14"
              onClick={() => {
                setChoosing(false);
                fileRef.current?.click();
              }}
            >
              Choose from gallery
            </Button>
          </div>
        </Modal>
      )}

      {view === "print" && data && stage === "" && (
        <div className="mb-4 flex flex-wrap gap-2">
          {(counts.needs_reprint ?? 0) > 0 && (
            <Badge tone="danger" dot>
              {number(counts.needs_reprint)} sent back for reprint
            </Badge>
          )}
          <Badge tone="neutral" dot>
            {number(counts.to_print)} new to print
          </Badge>
        </div>
      )}

      {view === "contact" && stage === "" && (counts.questions ?? 0) > 0 && (
        <div className="mb-4">
          <Alert tone="warn">
            {number(counts.questions)} {counts.questions === 1 ? "brick has" : "bricks have"} a question from the brick
            printer. They are at the top - answer them so the printer can carry on.
          </Alert>
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-3">
        {view === "contact" && (
          <Tabs
            variant="pill"
            items={stageTabs}
            value={stage}
            onChange={(k) => {
              setStage(k);
              setPage(1);
            }}
          />
        )}
        {view === "print" && (
          <Tabs
            variant="pill"
            items={[
              { key: "", label: "To print", count: (counts.to_print ?? 0) + (counts.needs_reprint ?? 0) },
              { key: "uploaded", label: "Uploaded", count: counts.uploaded ?? 0 },
            ]}
            value={stage}
            onChange={(k) => {
              setStage(k);
              setPage(1);
            }}
          />
        )}
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={isPrinter ? "Search name or crate" : "Search name, phone, receipt or crate"}
            className="min-w-0 flex-1 sm:w-64 sm:flex-none"
          />
          <Button variant="secondary" icon="filter" className="flex-none sm:hidden" aria-expanded={showFilters} onClick={() => setShowFilters((v) => !v)}>
            Filters
          </Button>
        </div>
        <div className={showFilters ? "contents" : "hidden sm:contents"}>
        <Select
          value={kind}
          onChange={(v) => {
            setKind(v);
            setPage(1);
          }}
          ariaLabel="Seva"
          className="w-48"
        >
          <option value="">All sevas</option>
          <option value="brick">Brick seva</option>
          <option value="golden">Golden brick seva</option>
          <option value="square">Square foot seva</option>
          <option value="mandir">Mandir nirmana seva</option>
        </Select>
        {(data?.devotees?.length ?? 0) > 0 && (
          <Select
            value={devotee}
            onChange={(v) => {
              setDevotee(v);
              setPage(1);
            }}
            ariaLabel="Added by"
            className="w-56"
          >
            <option value="">All bricks</option>
            <option value="any">Added by devotees</option>
            {data!.devotees!.map((d) => (
              <option key={d.id} value={d.id}>
                Added by {d.name}
              </option>
            ))}
          </Select>
        )}
        <Select
          value={uploaded}
          onChange={(v) => {
            setUploaded(v);
            setPage(1);
          }}
          ariaLabel="Picture uploaded"
          className="w-48"
        >
          <option value="">Picture uploaded: any time</option>
          <option value="today">Uploaded today</option>
          <option value="yesterday">Uploaded yesterday</option>
          <option value="7d">Uploaded in the last 7 days</option>
          <option value="30d">Uploaded in the last 30 days</option>
          <option value="month">Uploaded this month</option>
          <option value="custom">Uploaded between…</option>
        </Select>
        {uploaded === "custom" && (
          <>
            <Input type="date" aria-label="Uploaded from" value={upFrom} max={upTo || undefined} onChange={(e) => { setUpFrom(e.target.value); setPage(1); }} className="w-40" />
            <Input type="date" aria-label="Uploaded to" value={upTo} min={upFrom || undefined} onChange={(e) => { setUpTo(e.target.value); setPage(1); }} className="w-40" />
          </>
        )}
        <Select
          value={donated}
          onChange={(v) => {
            setDonated(v);
            setPage(1);
          }}
          ariaLabel="Donation date"
          className="w-48"
        >
          <option value="">Donation date: any time</option>
          <option value="today">Donated today</option>
          <option value="yesterday">Donated yesterday</option>
          <option value="7d">Donated in the last 7 days</option>
          <option value="30d">Donated in the last 30 days</option>
          <option value="month">Donated this month</option>
          <option value="custom">Donated between…</option>
        </Select>
        {donated === "custom" && (
          <>
            <Input type="date" aria-label="Donated from" value={doFrom} max={doTo || undefined} onChange={(e) => { setDoFrom(e.target.value); setPage(1); }} className="w-40" />
            <Input type="date" aria-label="Donated to" value={doTo} min={doFrom || undefined} onChange={(e) => { setDoTo(e.target.value); setPage(1); }} className="w-40" />
          </>
        )}
        <Select
          value={added}
          onChange={(v) => {
            setAdded(v);
            setPage(1);
          }}
          ariaLabel="Date added"
          className="w-48"
        >
          <option value="">Date added: any time</option>
          <option value="today">Added today</option>
          <option value="yesterday">Added yesterday</option>
          <option value="7d">Added in the last 7 days</option>
          <option value="30d">Added in the last 30 days</option>
          <option value="month">Added this month</option>
          <option value="custom">Added between…</option>
        </Select>
        {added === "custom" && (
          <>
            <Input type="date" aria-label="Added from" value={adFrom} max={adTo || undefined} onChange={(e) => { setAdFrom(e.target.value); setPage(1); }} className="w-40" />
            <Input type="date" aria-label="Added to" value={adTo} min={adFrom || undefined} onChange={(e) => { setAdTo(e.target.value); setPage(1); }} className="w-40" />
          </>
        )}
        <Select
          value={sort}
          onChange={(v) => {
            setSort(v);
            setPage(1);
          }}
          ariaLabel="Sort"
          className="w-44"
        >
          <option value="">Sort: usual order</option>
          <option value="new">Newest first</option>
          <option value="old">Oldest first</option>
        </Select>
        {view !== "contact" && (
          <Select
            value={priority}
            onChange={(v) => {
              setPriority(v);
              setPage(1);
            }}
            ariaLabel="Priority"
            className="w-40"
          >
            <option value="">Any priority</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </Select>
        )}
        </div>
      </div>

      {error && (
        <div className="mb-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}

      {/* A phone: one card per brick. */}
      <div className="space-y-3 md:hidden">
        {!data ? (
          [0, 1, 2].map((i) => <Skeleton key={i} className="h-40 w-full" />)
        ) : data.rows.length === 0 ? (
          <Card padded={false}>
            <EmptyState
              icon="box"
              title={view === "print" ? "Nothing to print" : view === "contact" ? "Nothing to contact yet" : "No records"}
              message={
                view === "print"
                  ? "New bricks appear here when a donor gives Rs 1,500 or more to Mandir nirmana, Brick or Square foot seva."
                  : view === "contact"
                  ? "Bricks appear here once the printer uploads their picture."
                  : "Donations of Rs 1,500 or more to Mandir nirmana, Brick or Square foot seva appear here on their own."
              }
            />
          </Card>
        ) : (
          data.rows.map((r) => brickCard(r))
        )}
        {data && data.total > 0 && (
          <Card padded={false} className="overflow-hidden">
            <Pagination page={data.page} limit={data.limit} total={data.total} totalPages={data.total_pages} onPage={setPage} unit="records" />
          </Card>
        )}
      </div>

      <div className="hidden md:block">
      <TableShell stack={false}>
        <Thead>
          {view === "contact" && <Th>Picture</Th>}
          {view !== "contact" && <Th>Priority</Th>}
          <Th>{view === "print" ? "Name to print" : "Donor name"}</Th>
          {view !== "print" && <Th>Name to print</Th>}
          {showMoney && <Th>Phone</Th>}
          {showMoney && <Th align="right">Amount</Th>}
          {showMoney && <Th>Receipt no.</Th>}
          <Th>Seva</Th>
          <Th>Crate</Th>
          {view === "print" && isPrinter && <Th>Waiting</Th>}
          <Th>Added</Th>
          <Th>Picture uploaded</Th>
          <Th>Status</Th>
          {view === "contact" && canContact && <Th>Contact</Th>}
          {view === "contact" && canContact && <Th>Update</Th>}
          {view !== "contact" && canUpload && <Th>{view === "print" ? "Picture" : "Upload"}</Th>}
          {view === "all" && <Th>Picture</Th>}
        </Thead>
        {!data ? (
          <SkeletonRows rows={6} cols={cols} />
        ) : (
          <Tbody>
            {data.rows.length === 0 ? (
              <tr>
                <td colSpan={cols}>
                  <EmptyState
                    icon="box"
                    title={
                      view === "print"
                        ? "Nothing to print"
                        : view === "contact"
                        ? "No pictures to follow up"
                        : "Nobody here yet"
                    }
                    message={
                      view === "print"
                        ? "New bricks appear here when a donor gives Rs 1,500 or more."
                        : view === "contact"
                        ? "Bricks appear here once the printer uploads their picture."
                        : "Donations of Rs 1,500 or more to Mandir nirmana, Brick or Square foot seva appear here on their own."
                    }
                  />
                </td>
              </tr>
            ) : (
              data.rows.map((r) => (
                <tr key={r.ref} className={r.status === "needs_reprint" && view === "print" ? "bg-danger/5" : undefined}>
                  {view === "contact" && (
                    <Td>
                      {r.has_image ? (
                        <Picture row={r} />
                      ) : r.has_previous_image ? (
                        <div className="text-center">
                          <Picture row={r} previous />
                          <span className="mt-0.5 block text-[0.6875rem] text-ink-muted">Sent back</span>
                        </div>
                      ) : (
                        <span className="text-ink-faint">-</span>
                      )}
                    </Td>
                  )}
                  {view !== "contact" && (
                    <Td>
                      {isAdmin ? (
                        <Select
                          value={r.priority}
                          onChange={(v) => void setRowPriority(r.ref, v)}
                          ariaLabel={`Priority for ${r.donor_name ?? "record"}`}
                          className="w-28"
                        >
                          <option value="high">High</option>
                          <option value="medium">Medium</option>
                          <option value="low">Low</option>
                        </Select>
                      ) : (
                        <Badge tone={PRIORITY_TONE[r.priority]}>
                          {r.priority[0].toUpperCase() + r.priority.slice(1)}
                        </Badge>
                      )}
                    </Td>
                  )}
                  <Td className="font-medium text-ink">
                    {view === "print" ? printName(r) : r.donor_name || "-"}
                    {r.origin === "manual" && (
                      <span className="ml-2 align-middle">
                        <AddedBy row={r} isAdmin={isAdmin} onChanged={() => void load()} />
                      </span>
                    )}
                    {/* The honoree is what gets printed, so the donor is the small print. */}
                    {view === "print" && r.honoree_name && r.donor_name && (
                      <span className="mt-0.5 block text-xs font-normal text-ink-muted">Donor: {r.donor_name}</span>
                    )}
                  </Td>
                  {view !== "print" && (
                    <Td>{r.honoree_name || <span className="text-ink-faint">-</span>}</Td>
                  )}
                  {showMoney && <Td className="tabular-nums">{r.phone || "-"}</Td>}
                  {showMoney && (
                    <Td align="right" className="tabular-nums font-medium text-ink">
                      {r.amount != null ? currency(r.amount) : "-"}
                    </Td>
                  )}
                  {showMoney && (
                    <Td className="whitespace-nowrap font-mono text-xs">
                      {r.receipt_number || <span className="text-ink-faint">-</span>}
                    </Td>
                  )}
                  <Td>
                    <Badge tone="brand">{kindName(r)}</Badge>
                  </Td>
                  <Td>
                    <CrateCell row={r} editable={canUpload} onSaved={() => void load()} />
                  </Td>
                  {view === "print" && isPrinter && <Td className="whitespace-nowrap">{waiting(r.donated_at)}</Td>}
                  <Td className="whitespace-nowrap">{shortDate(r.added_at ?? r.donated_at)}</Td>
                  <Td className="whitespace-nowrap text-xs text-ink-muted">{r.uploaded_at ? dateTime(r.uploaded_at) : "-"}</Td>
                  <Td>
                    {statusBlock(r)}
                  </Td>

                  {view === "contact" && canContact && (
                    <Td>
                      <ContactIcons row={r} />
                    </Td>
                  )}
                  {view === "contact" && canContact && (
                    <Td>
                      {updateBlock(r)}
                    </Td>
                  )}

                  {view !== "contact" && canUpload && (
                    <Td>
                      {uploadBlock(r)}
                    </Td>
                  )}
                  {view === "all" && (
                    <Td>{r.has_image ? <Picture row={r} /> : <span className="text-ink-faint">-</span>}</Td>
                  )}
                </tr>
              ))
            )}
            {data.total > 0 && (
              <tr>
                <td colSpan={cols} className="p-0">
                  <Pagination
                    page={data.page}
                    limit={data.limit}
                    total={data.total}
                    totalPages={data.total_pages}
                    onPage={setPage}
                    unit="records"
                  />
                </td>
              </tr>
            )}
          </Tbody>
        )}
      </TableShell>
      </div>

      {logging && (
        <LogCall
          row={logging}
          onClose={() => setLogging(null)}
          onDone={() => {
            setLogging(null);
            toast.success("Call logged");
            void load();
          }}
        />
      )}
      {pending && (
        <Modal
          title={pending.row.status === "in_review" ? "Replace the picture" : "Check the picture"}
          onClose={closePreview}
          wide
          footer={
            <>
              <Button variant="secondary" onClick={closePreview}>
                Cancel
              </Button>
              <Button variant="secondary" icon="refresh" onClick={() => pickFile(pending.row)}>
                Choose another
              </Button>
              <Button icon="upload" loading={busy === pending.row.ref} onClick={() => void confirmUpload()}>
                {pending.row.status === "in_review" ? "Replace picture" : "Upload picture"}
              </Button>
            </>
          }
        >
          <p className="mb-3 text-sm text-ink-muted">
            {printName(pending.row)} - {KIND_LABEL[pending.row.kind]}.{" "}
            {pending.row.status === "in_review"
              ? "The current picture will be deleted and replaced by this one."
              : "Is the name clear and the whole brick in the picture? If not, choose another."}
          </p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={pending.url} alt="Picture to upload" className="mx-auto max-h-[60vh] w-auto rounded-control ring-1 ring-line-soft" />
          <div className="mt-3">
            <Field label="Note for the caller (optional)" hint="For example: what you changed, or a question about the name.">
              <Textarea value={uploadNote} rows={2} maxLength={500} onChange={(e) => setUploadNote(e.target.value)} />
            </Field>
          </div>
        </Modal>
      )}
      {bulk && (
        <BulkUpload
          onClose={() => setBulk(false)}
          onDone={(added) => {
            setBulk(false);
            toast.success(`${added} record${added === 1 ? "" : "s"} added`, "They are on the print list.");
            void load();
          }}
        />
      )}
      {adding && (
        <AddRecord
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            toast.success("Record added", "It is on the print list.");
            void load();
          }}
        />
      )}
      {deleting && (
        <Modal
          title="Delete this brick record?"
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button variant="secondary" onClick={() => setDeleting(null)}>Cancel</Button>
              <Button variant="danger" loading={deletingBusy} onClick={() => void deleteRow()}>Yes, delete it</Button>
            </>
          }
        >
          <div className="space-y-2 text-sm">
            <p className="font-semibold text-ink">{printName(deleting)}</p>
            <p className="text-ink-muted">This removes the record, its picture and its notes for good. The donation itself is not touched. It cannot be undone.</p>
          </div>
        </Modal>
      )}
      {talking && <Messages row={talking} asking={isPrinter || view === "print"} onClose={() => setTalking(null)} onChanged={() => void load()} />}
      {sendingBack && (
        <SendBack
          row={sendingBack}
          onClose={() => setSendingBack(null)}
          onDone={() => {
            setSendingBack(null);
            toast.success("Sent back to the printer");
            void load();
          }}
        />
      )}
    </div>
  );
}

/* --------------------------------------------------------------- the dialogs */

type DevoteeOption = { id: string; name: string; phone: string };

/** The active devotees an admin can file a brick under (loaded once, admin only). */
function useDevotees(): DevoteeOption[] {
  const [list, setList] = useState<DevoteeOption[]>([]);
  useEffect(() => {
    apiClient
      .get<{ devotees: DevoteeOption[] }>("/api/seva-wall/devotee-options")
      .then((r) => setList(r.devotees))
      .catch(() => undefined);
  }, []);
  return list;
}

function DevoteeSelect({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: DevoteeOption[] }) {
  return (
    <Select value={value} onChange={onChange} ariaLabel="Added by devotee">
      <option value="">Not filed under a devotee</option>
      {options.map((d) => (
        <option key={d.id} value={d.id}>
          {d.name} - {d.phone}
        </option>
      ))}
    </Select>
  );
}

/** "Added by <devotee>" - and, for an admin, a way to change who a hand-added brick is filed under. */
function AddedBy({ row, isAdmin, onChanged }: { row: Row; isAdmin: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Badge tone="neutral">{row.devotee_name ? `Added by ${row.devotee_name}` : "Added by hand"}</Badge>
      {isAdmin && (
        <button type="button" className="ml-1.5 text-[0.75rem] font-medium text-brand-700 hover:underline" onClick={() => setOpen(true)}>
          {row.devotee_name ? "Change" : "Add devotee"}
        </button>
      )}
      {open && <ChangeDevotee row={row} onClose={() => setOpen(false)} onDone={() => { setOpen(false); onChanged(); }} />}
    </>
  );
}

function ChangeDevotee({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: () => void }) {
  const devotees = useDevotees();
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await apiClient.post(`/api/seva-wall/${row.ref}/devotee`, { devotee_id: id || null });
      toast.success(id ? "Filed under the devotee" : "Taken back from the devotee", id ? "It is in their portal." : undefined);
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Added by devotee"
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
      {error && (
        <div className="mb-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}
      <p className="mb-3 text-sm text-ink-muted">
        {row.honoree_name || row.donor_name}: pick the devotee this brick belongs to. It then reads "Added by" them and shows in their devotee portal.
        {row.devotee_name ? ` Now: ${row.devotee_name}.` : ""}
      </p>
      <Field label="Devotee">
        <DevoteeSelect value={id} onChange={setId} options={devotees} />
      </Field>
    </Modal>
  );
}

function AddRecord({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [f, setF] = useState({
    donor_name: "",
    phone: "",
    amount: "",
    receipt_number: "",
    priority: "medium",
    donated_on: "",
  });
  const devotees = useDevotees();
  const [devoteeId, setDevoteeId] = useState("");
  const [names, setNames] = useState<string[]>([""]);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));

  const phone = f.phone.replace(/\D/g, "");
  const missing = {
    donor_name: !f.donor_name.trim(),
    phone: phone.length < 10,
    amount: !(Number(f.amount) >= 1500),
    names: names.length > 1 && names.some((n) => !n.trim()),
  };
  const invalid = Object.values(missing).some(Boolean);

  async function save() {
    setShown(true);
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.post("/api/seva-wall", { ...f, amount: Number(f.amount), honoree_names: names.map((n) => n.trim()), devotee_id: devoteeId || undefined });
      onAdded();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Add record"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button icon="plus" loading={busy} onClick={() => void save()}>
            Add record
          </Button>
        </>
      }
    >
      {error && (
        <div className="mb-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Donor name" required error={shown && missing.donor_name ? "Enter the donor name." : undefined}>
          <Input value={f.donor_name} onChange={(e) => set({ donor_name: e.target.value })} invalid={shown && missing.donor_name} />
        </Field>
        <Field label="Phone number" required error={shown && missing.phone ? "Enter the 10-digit number." : undefined}>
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
        <Field label="Donation receipt no." hint="Optional for now">
          <Input value={f.receipt_number} onChange={(e) => set({ receipt_number: e.target.value })} />
        </Field>
        <Field label="Priority">
          <Select value={f.priority} onChange={(v) => set({ priority: v })} ariaLabel="Priority">
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </Select>
        </Field>
        <Field label="Donation date" hint="Optional">
          <Input type="date" value={f.donated_on} onChange={(e) => set({ donated_on: e.target.value })} />
        </Field>
        <NamesField names={names} amount={Number(f.amount)} onChange={setNames} label="Name to print" hint="Optional - printed if given" showErrors={shown} />
        <Field label="Added by devotee" hint="Optional - the brick shows in their devotee portal">
          <DevoteeSelect value={devoteeId} onChange={setDevoteeId} options={devotees} />
        </Field>
      </div>
    </Modal>
  );
}

function SendBack({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    if (!note.trim()) return setError("Say what is wrong, so the printer knows what to fix.");
    setBusy(true);
    setError(null);
    try {
      await apiClient.post(`/api/seva-wall/${row.ref}/send-back`, { note: note.trim() });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Send back to the printer"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon="arrowLeft" loading={busy} onClick={() => void send()}>
            Send back
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-ink-muted">
        {row.donor_name} - {KIND_LABEL[row.kind]}. The brick goes to the top of the print list with your reason. The
        picture is kept.
      </p>
      {error && (
        <div className="mb-3">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}
      <Field label="What is wrong with it?" required>
        <Textarea
          value={note}
          maxLength={300}
          placeholder="For example: the name is cut off, or the picture is blurry"
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
    </Modal>
  );
}

interface BulkResult {
  dry_run: boolean;
  ready: number;
  added: number;
  problems: number;
  duplicates: number;
  issues: { row: number; status: "error" | "duplicate"; message?: string; donor_name?: string }[];
}

/**
 * Add many records from a sheet. The file is read, then CHECKED without writing
 * anything, so the person sees how many are ready and which rows have a problem
 * (and why) before they press Import. Good rows go in and bad rows are skipped;
 * one bad row never blocks the rest.
 */
function BulkUpload({ onClose, onDone }: { onClose: () => void; onDone: (added: number) => void }) {
  const [sheet, setSheet] = useState<ParsedSheet | null>(null);
  const [fileName, setFileName] = useState("");
  const [result, setResult] = useState<BulkResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const devotees = useDevotees();
  const [devoteeId, setDevoteeId] = useState("");

  const send = (s: ParsedSheet, dryRun: boolean) =>
    apiClient.post<BulkResult>("/api/seva-wall/bulk", {
      headers: s.headers,
      rows: s.rows,
      row_numbers: s.rowNumbers,
      dry_run: dryRun,
      devotee_id: devoteeId || undefined,
    });

  async function choose(file: File | undefined) {
    if (inputRef.current) inputRef.current.value = "";
    if (!file) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const sheets = await readSpreadsheet(file);
      const first = sheets[0];
      setSheet(first);
      setFileName(file.name);
      setResult(await send(first, true));
    } catch (e) {
      setSheet(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function importNow() {
    if (!sheet) return;
    setBusy(true);
    setError(null);
    try {
      const r = await send(sheet, false);
      onDone(r.added);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Bulk upload"
      onClose={onClose}
      wide
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button icon="upload" disabled={!result || result.ready === 0} loading={busy} onClick={() => void importNow()}>
            {result && result.ready > 0 ? `Add ${result.ready} record${result.ready === 1 ? "" : "s"}` : "Add records"}
          </Button>
        </>
      }
    >
      <div className="mb-4">
        <Field label="Added by devotee" hint="Optional - choose before picking the file. Every brick in it is filed under this devotee and shows in their portal.">
          <DevoteeSelect value={devoteeId} onChange={setDevoteeId} options={devotees} />
        </Field>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={SPREADSHEET_ACCEPT}
        className="hidden"
        onChange={(e) => void choose(e.target.files?.[0])}
      />
      <div className="mb-4 space-y-2 text-sm text-ink-muted">
        <p>
          Upload a CSV or Excel file. It needs the columns <b className="text-ink">Donor name, Phone, Amount</b>.
          These are optional: <b className="text-ink">Name to print, Receipt no., Priority, Date</b>. A missing or blank
          priority becomes Medium. Only donations of Rs 1,500 or more are added, and each is a brick.
        </p>
        <p>
          Rs 1,500 is one brick. When one donor gave for several, keep them on one row and put every name in the{" "}
          <b className="text-ink">Name to print</b> cell separated by a semicolon (for example <b className="text-ink">Ravi; Sita; Gopal</b>),
          with the total in Amount (Rs 4,500 for those three). The amount is shared out and each name becomes its own brick.
          Separate rows, one name each at Rs 1,500, work too.
        </p>
        <p>The file is checked first and nothing is added until you press the button.</p>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Button variant="secondary" icon="file" loading={busy && !result} onClick={() => inputRef.current?.click()}>
          {sheet ? "Choose another file" : "Choose file"}
        </Button>
        <Button
          variant="ghost"
          icon="download"
          onClick={() =>
            downloadSample("seva-wall-sample.csv", [
              ["Donor Name", "Name to print", "Phone", "Amount", "Receipt No", "Priority", "Date"],
              ["Asha Rao", "Late Sri Rao", "9876543210", "1500", "", "Medium", "21/10/2026"],
              ["Bala Krishna", "Ravi; Sita; Gopal", "9876543211", "4500", "HKMI/2026/1", "High", ""],
            ])
          }
        >
          Download sample
        </Button>
        {fileName && <span className="text-sm text-ink-muted">{fileName}</span>}
      </div>

      {error && (
        <div className="mb-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}

      {result && (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            <Badge tone="good" dot>
              {number(result.ready)} ready to add
            </Badge>
            {result.problems > 0 && (
              <Badge tone="danger" dot>
                {number(result.problems)} with a problem
              </Badge>
            )}
            {result.duplicates > 0 && (
              <Badge tone="warn" dot>
                {number(result.duplicates)} already there
              </Badge>
            )}
          </div>
          {result.issues.length > 0 && (
            <div className="max-h-64 overflow-y-auto rounded-control ring-1 ring-line-soft">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-sunken text-left text-2xs uppercase tracking-[0.06em] text-ink-muted">
                  <tr>
                    <th className="px-3 py-2">Row</th>
                    <th className="px-3 py-2">Donor</th>
                    <th className="px-3 py-2">Why it is skipped</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {result.issues.map((x) => (
                    <tr key={x.row}>
                      <td className="px-3 py-2 tabular-nums">{x.row}</td>
                      <td className="px-3 py-2">{x.donor_name || "-"}</td>
                      <td className="px-3 py-2 text-ink-soft">
                        {x.message ? x.message[0].toUpperCase() + x.message.slice(1) : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

/**
 * The donor ANSWERED: write down what they said, and - if they asked to be called
 * again - the day. That day the caller gets a reminder and the brick comes back to
 * the top of the list. (A call nobody answered is not a dialog: it is one tap on
 * "Not answered", which only updates the status.)
 */
function LogCall({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [day, setDay] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!note.trim()) return setError("Write what the donor said.");
    setBusy(true);
    setError(null);
    try {
      await apiClient.post(`/api/seva-wall/${row.ref}/call`, { outcome: "answered", note: note.trim(), follow_up_on: day });
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Call answered"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button icon="check" loading={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-ink-muted">
        {row.donor_name} - {KIND_LABEL[row.kind]}
        {row.phone ? ` - ${row.phone}` : ""}
      </p>
      {row.last_call_note && (
        <p className="mb-3 rounded-control bg-sunken px-3 py-2 text-sm text-ink-soft">
          Last time: "{row.last_call_note}"
        </p>
      )}
      {error && (
        <div className="mb-3">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}
      <div className="grid gap-4">
        <Field label="What did the donor say?" required>
          <Textarea
            value={note}
            maxLength={500}
            placeholder="For example: wants to give another brick, will pay next week, asked for the picture on WhatsApp"
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
        <Field label="Call again on" hint="Optional - you get a reminder that morning, and the brick moves to the top of your list">
          <Input type="date" min={todayIST()} value={day} onChange={(e) => setDay(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
