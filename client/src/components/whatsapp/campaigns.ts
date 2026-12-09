// Shared by the WhatsApp campaigns screens: the list, one campaign, and the gate check-in.
// The numbers come from the server (services/waCampaigns.ts); these are only the shapes and the wording.

import { apiClient } from "@/lib/api";

export interface CampaignSummary {
  id: string;
  name: string | null;
  template: string | null;
  /** Which WhatsApp number sent it. */
  platform?: "flaxxa" | "gupshup" | "both";
  first_sent_at: string;
  last_sent_at: string;
  parts: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  not_on_whatsapp: number;
  opted_out: number;
  meta_limit: number;
  failed_other: number;
  pending: number;
  yes: number;
  no: number;
  no_reply: number;
  donors: number;
  raised: number;
  /** Donations through the campaign's link (its utm_campaign tag). */
  link: LinkStats | null;
  came?: number;
  came_said_yes?: number;
  walk_ins?: number;
}

export interface LinkStats {
  /** The utm_campaign counted; null when the campaign has no link. */
  tag: string | null;
  /** Whether an admin chose the tag (false: it is the template name). */
  tag_set: boolean;
  from: string;
  until: string;
  donations: number;
  donors: number;
  raised: number;
}

export interface LinkDonation {
  /** The donor in DRM, to open their profile. */
  person_id: string | null;
  name: string | null;
  phone: string | null;
  amount: number;
  given_at: string;
  utm_source: string | null;
  utm_medium: string | null;
  page: string | null;
  was_sent: boolean;
  /** The donor's giving in DRM, all time (this gift included). */
  gifts: number;
  total_given: number;
  first_given_at: string | null;
}

export interface CampaignPerson {
  phone: string;
  name: string | null;
  status: string;
  fail_reason: string | null;
  sent_at: string;
  answer: "yes" | "no" | null;
  answered_at: string | null;
  gave: number | null;
  came_at: string | null;
  walk_in?: boolean;
}

/** Messages WhatsApp accepted: everything except the failed ones. */
export const accepted = (c: CampaignSummary) => c.sent - c.failed;
/** Whether anyone answered Yes or No, so the invitation parts are worth showing. */
export const hasAnswers = (c: CampaignSummary) => c.yes + c.no > 0 || (c.came ?? 0) > 0;
export const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "-");

export const FAIL_REASONS: { key: "not_on_whatsapp" | "opted_out" | "meta_limit" | "failed_other"; label: string; help: string; tone: "danger" | "warn" | "neutral" }[] = [
  { key: "not_on_whatsapp", label: "Not on WhatsApp", help: "WhatsApp could not deliver to this number. Remove it from the CRM and call instead.", tone: "danger" },
  { key: "opted_out", label: "Stopped marketing messages", help: "The person turned off marketing messages. Remove it from the CRM.", tone: "danger" },
  { key: "meta_limit", label: "Held back by Meta", help: "Meta limits how many marketing messages one person gets. The number is fine: call them, and they will get later campaigns.", tone: "warn" },
  { key: "failed_other", label: "Temporary", help: "A passing WhatsApp error. Nothing to do.", tone: "neutral" },
];

/** Download a CSV from an API path (the routes need the sign-in header, so a plain link cannot do it). */
export async function downloadCsv(path: string, filename: string): Promise<void> {
  const blob = await apiClient.getBlob(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.replace(/[\\/:*?"<>|]+/g, "-");
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked a moment later: Safari has not always finished reading the blob when click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
