// Sends a one-time code on WhatsApp, through Flaxxa and the approved "otp" template - the same
// path the campaigner server uses for its OTP login.
//
// Authentication templates: Meta rewrites the copy-code button into a URL button at approval, so
// the code is supplied TWICE - as the body variable and as the button's URL parameter. Flaxxa
// answers HTTP 200 even when Meta rejects the message, so the ONLY reliable success signal is a
// non-null message id.
//
// Settings: FLAXXA_TOKEN (required), FLAXXA_OTP_TEMPLATE (default "otp").

import { useOmni, omniSendOtp } from './omni';

export type OtpSender = (phone10: string, code: string) => Promise<void>;

const flaxxaSender: OtpSender = async (phone10, code) => {
  const token = process.env.FLAXXA_TOKEN;
  if (!token) throw new Error('FLAXXA_TOKEN is not set, so no WhatsApp can be sent.');
  const res = await fetch('https://wapi.flaxxa.com/api/v1/sendtemplatemessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      token,
      phone: `91${phone10}`,
      template_name: process.env.FLAXXA_OTP_TEMPLATE || 'otp',
      template_language: 'en',
      components: [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
      ],
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { message_wamid?: string; wamid?: string };
  if (!body.message_wamid && !body.wamid) {
    console.error(`WhatsApp OTP rejected for ${phone10}:`, JSON.stringify(body).slice(0, 300));
    throw new Error('WhatsApp did not accept the OTP message');
  }
};

// Running locally without a Flaxxa token: print the code in the server log instead of sending
// it, so a developer can sign in as a devotee. Never in production, where a missing token must
// fail loudly rather than quietly let anyone read codes from a log.
const consoleSender: OtpSender = async (phone10, code) => {
  console.log(`[devotee OTP] ${phone10}: ${code}  (development only - FLAXXA_TOKEN is not set, so nothing was sent)`);
};

const defaultSender = (): OtpSender =>
  useOmni() ? omniSendOtp : !process.env.FLAXXA_TOKEN && process.env.NODE_ENV !== 'production' ? consoleSender : flaxxaSender;

let sender: OtpSender | null = null;

/** Tests swap this so no real message is ever sent. */
export function setOtpSender(fn: OtpSender | null) {
  sender = fn;
}

export const sendOtp: OtpSender = (phone10, code) => (sender ?? defaultSender())(phone10, code);
