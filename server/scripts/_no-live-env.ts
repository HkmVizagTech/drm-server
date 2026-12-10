// Import this FIRST in a test script (before any other import).
//
// server/.env holds the production keys (storage bucket, the HKM and Annadan sites, push). dotenv loads it for
// anything not already set, and some modules (storage.ts) read their settings the moment they are imported, so a
// `delete process.env.X` further down the test file is too late. Importing this first blanks every live setting
// before those modules load, so a test can never upload to the real bucket or call a real site.
for (const k of Object.keys(process.env)) {
  if (/^(R2_|HKMV_|ANNADAN_|WEB_PUSH_|WA_CRM_|META_|FLAXXA_|OMNIO_|WA_PROVIDER|DCC_|RAZORPAY_|GOOGLE_MAPS)/.test(k)) process.env[k] = '';
}
// An empty value still counts as "set", so dotenv will not fill it in from .env afterwards.
for (const k of [
  'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_BASE_URL', 'R2_ENDPOINT',
  'HKMV_API_URL', 'HKMV_INTERNAL_SECRET', 'ANNADAN_API_URL', 'ANNADAN_INTERNAL_SECRET',
  'WEB_PUSH_PUBLIC_KEY', 'WEB_PUSH_PRIVATE_KEY', 'WA_CRM_MONGODB_URI', 'META_TOKEN', 'FLAXXA_TOKEN', 'OMNIO_API_KEY',
]) {
  if (process.env[k] === undefined) process.env[k] = '';
}
export {};
