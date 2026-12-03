// Who a WhatsApp campaign went to, and who answered Yes or No.
//
// An invitation is sent as a template with two quick-reply buttons ("Yes, I will come" / "No, I cannot come").
// The donor's tap comes back as an ordinary message from them, marked reply_kind = 'button' (see parseInbound).
// A campaign's recipients are its messages (campaign_id, from the WhatsApp CRM - see recordCampaignSends).
// Nothing extra is stored for an answer: it is read from the donor's messages, so it is right for a donor who
// changes their mind (the latest answer wins) and cannot drift out of step with the chat.
//
// WHAT COUNTS AS AN ANSWER
//   - a tap on a button whose label starts with Yes or No; or
//   - a typed message that is nothing but yes / no (haan / nahi), because donors often type instead of tapping.
// A sentence that merely starts with "no" ("No problem, I will come") is NOT counted: it could mean either, and a
// wrong count is worse than a missing one. The caller sees it in the chat and can decide.
// An answer belongs to the latest campaign sent to that donor before it, within 14 days.

import pool from '../db/pool';

const BUTTON_ANSWER = String.raw`^\s*(yes|y|haan|ha|no|n|nahi)(\W|$)`;
const TYPED_ANSWER = String.raw`^\s*(yes|no|haan|nahi)\W*$`;
const IS_YES = String.raw`^\s*(yes|y|haan|ha)(\W|$)`;

export const CAMPAIGN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** The donor's answer to the campaign message `cm`, if any: their latest Yes/No after it. */
const ANSWER = `
  LEFT JOIN LATERAL (
    SELECT CASE WHEN r.body ~* '${IS_YES}' THEN 'yes' ELSE 'no' END AS answer, r.created_at AS at
      FROM wa_messages r
     WHERE r.conversation_id = cm.conversation_id
       AND r.direction = 'inbound' AND r.msg_type = 'text'
       AND r.created_at > cm.created_at AND r.created_at < cm.created_at + INTERVAL '14 days'
       AND ((r.reply_kind = 'button' AND r.body ~* '${BUTTON_ANSWER}') OR r.body ~* '${TYPED_ANSWER}')
       AND NOT EXISTS (SELECT 1 FROM wa_messages n
                        WHERE n.conversation_id = cm.conversation_id AND n.campaign_id IS NOT NULL AND n.campaign_id <> cm.campaign_id
                          AND n.created_at > cm.created_at AND n.created_at < r.created_at)
     ORDER BY r.created_at DESC LIMIT 1
  ) a ON TRUE`;

export interface CampaignSummary {
  id: string;
  name: string | null;
  template: string | null;
  first_sent_at: string;
  sent: number;
  delivered: number;
  read: number;
  yes: number;
  no: number;
  no_reply: number;
}

/** The most recent campaigns, newest first, each with its delivery and answer counts. */
export async function listCampaigns(limit = 60): Promise<CampaignSummary[]> {
  const r = await pool.query(
    `SELECT cm.campaign_id AS id, MAX(cm.campaign_name) AS name, MAX(cm.template_name) AS template, MIN(cm.created_at) AS first_sent_at,
            COUNT(*)::int AS sent,
            COUNT(*) FILTER (WHERE cm.status IN ('delivered', 'read'))::int AS delivered,
            COUNT(*) FILTER (WHERE cm.status = 'read')::int AS read,
            COUNT(*) FILTER (WHERE a.answer = 'yes')::int AS yes,
            COUNT(*) FILTER (WHERE a.answer = 'no')::int AS no,
            COUNT(*) FILTER (WHERE a.answer IS NULL)::int AS no_reply
       FROM wa_messages cm ${ANSWER}
      WHERE cm.direction = 'outbound'
        AND cm.campaign_id IN (SELECT campaign_id FROM wa_messages WHERE campaign_id IS NOT NULL AND direction = 'outbound'
                                GROUP BY campaign_id ORDER BY MIN(created_at) DESC LIMIT $1)
      GROUP BY cm.campaign_id
      ORDER BY MIN(cm.created_at) DESC`,
    [limit]
  );
  return r.rows;
}

export interface CampaignPerson {
  conversation_id: string;
  phone: string;
  name: string | null;
  message_status: string;
  sent_at: string;
  answer: 'yes' | 'no' | null;
  answered_at: string | null;
}

/** Everyone the campaign was sent to, with their answer. Capped so a huge campaign cannot hang the screen. */
export async function campaignPeople(campaignId: string, cap = 20000): Promise<{ campaign: CampaignSummary | null; people: CampaignPerson[] }> {
  const rows = (
    await pool.query(
      `SELECT cm.conversation_id, c.phone, COALESCE(NULLIF(c.display_name, ''), p.name) AS name,
              cm.status AS message_status, cm.created_at AS sent_at, a.answer, a.at AS answered_at
         FROM wa_messages cm
         JOIN wa_conversations c ON c.id = cm.conversation_id
         LEFT JOIN people p ON p.id = c.person_id
         ${ANSWER}
        WHERE cm.campaign_id = $1 AND cm.direction = 'outbound'
        ORDER BY (a.answer = 'yes') DESC NULLS LAST, (a.answer = 'no') DESC NULLS LAST, COALESCE(NULLIF(c.display_name, ''), p.name), c.phone
        LIMIT $2`,
      [campaignId, cap]
    )
  ).rows as CampaignPerson[];
  if (!rows.length) return { campaign: null, people: [] };
  const head = (
    await pool.query(
      `SELECT MAX(campaign_name) AS name, MAX(template_name) AS template, MIN(created_at) AS first_sent_at FROM wa_messages WHERE campaign_id = $1 AND direction = 'outbound'`,
      [campaignId]
    )
  ).rows[0];
  const count = (f: (p: CampaignPerson) => boolean) => rows.filter(f).length;
  return {
    campaign: {
      id: campaignId, name: head.name, template: head.template, first_sent_at: head.first_sent_at,
      sent: rows.length,
      delivered: count((p) => p.message_status === 'delivered' || p.message_status === 'read'),
      read: count((p) => p.message_status === 'read'),
      yes: count((p) => p.answer === 'yes'),
      no: count((p) => p.answer === 'no'),
      no_reply: count((p) => p.answer === null),
    },
    people: rows,
  };
}
