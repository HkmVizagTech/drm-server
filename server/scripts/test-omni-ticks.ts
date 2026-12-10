// Omni ticks: a message DRM sent through Omni moves to delivered/read when Omni's delivery log says so.
// Reads one real message from Omni (read-only; the id below is the office's own test message). Needs TEST_OMNI_KEY.
import './_no-live-env';
import pool from '../src/db/pool';
import { ensureConversation } from '../src/services/whatsappChat';

let failed = 0;
const check = (n: string, ok: boolean, x?: unknown) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' ' + JSON.stringify(x)}`); if (!ok) failed++; };

async function main() {
  if (!process.env.TEST_OMNI_KEY) { console.log('  skipped (TEST_OMNI_KEY not set)'); return; }
  process.env.OMNIO_API_KEY = process.env.TEST_OMNI_KEY;
  const { pollOmniTicks } = await import('../src/services/omniTicks');
  const conv = await ensureConversation('6302787849');
  const real = '01a25f2a-1b44-7b37-94d4-7cf570cf45bc';
  const mk = async (pid: string, status: string) =>
    (await pool.query(`INSERT INTO wa_messages (conversation_id, direction, msg_type, body, provider_msg_id, status, channel) VALUES ($1,'outbound','template','t',$2,$3,'flaxxa') RETURNING id`, [conv!.id, pid, status])).rows[0].id as string;
  const a = await mk(real, 'sent');
  const flaxxaOld = await mk('123456', 'sent'); // a Flaxxa-era numeric id is never looked up
  const n = await pollOmniTicks();
  const st = async (id: string) => (await pool.query(`SELECT status, delivered_at, read_at FROM wa_messages WHERE id=$1`, [id])).rows[0];
  const ra = await st(a);
  check('a sent message becomes read, with its times', ra.status === 'read' && !!ra.delivered_at && !!ra.read_at && n >= 1, ra);
  check('an old Flaxxa-era message is left alone', (await st(flaxxaOld)).status === 'sent');
  await pool.query(`DELETE FROM wa_conversations WHERE id=$1`, [conv!.id]);
  await pool.end();
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
