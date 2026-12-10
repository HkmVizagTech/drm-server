// Omni's webhook: a donor's "Hi" lands in the chat, a read tick updates a message, a bad signature is refused.
import './_no-live-env';
import { createHmac } from 'crypto';
import pool from '../src/db/pool';
import { ingestOmni, omniSignatureOk } from '../src/services/omniInbound';

let failed = 0;
const check = (n: string, ok: boolean, x?: unknown) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' ' + JSON.stringify(x)}`); if (!ok) failed++; };
const meta = (value: object) => ({ entry: [{ id: 'w', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: 'p' }, ...value } }] }] });
const send = (event: string, data: object) => { const b = { id: 'e', event, created: 1, data }; return ingestOmni(b, JSON.stringify(b)); };

async function main() {
  await pool.query(`CREATE TABLE IF NOT EXISTS wa_omni_events (id BIGSERIAL PRIMARY KEY, received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), body TEXT NOT NULL)`);
  const phone = '9000000123';
  const inbound = meta({ contacts: [{ wa_id: `91${phone}`, profile: { name: 'Test Donor' } }], messages: [{ id: 'wamid.OMNITEST1', from: `91${phone}`, type: 'text', text: { body: 'Hi' }, timestamp: '1796893678' }] });
  const r1 = await send('omnio.message.inbound', { raw: inbound, body: 'Hi' });
  const r2 = await send('omnio.message.inbound', { raw: inbound, body: 'Hi' });
  const msgs = (await pool.query(`SELECT m.body, m.direction FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id WHERE c.phone = $1`, [phone])).rows;
  check('a donor\'s Hi is stored in the chat', r1.messages === 1 && msgs.length === 1 && msgs[0].body === 'Hi' && msgs[0].direction === 'inbound', { r1, msgs });
  check('the same event twice is stored once', msgs.length === 1 && r2.messages <= 1, msgs);

  const conv = (await pool.query(`SELECT id FROM wa_conversations WHERE phone = $1`, [phone])).rows[0].id;
  await pool.query(`INSERT INTO wa_messages (conversation_id, direction, msg_type, body, wamid, status, channel) VALUES ($1,'outbound','text','x','wamid.OMNIOUT1','sent','flaxxa')`, [conv]);
  await send('omnio.whatsapp.event', { raw: meta({ statuses: [{ id: 'wamid.OMNIOUT1', status: 'delivered', timestamp: '1796893700', recipient_id: `91${phone}` }] }) });
  check('a delivered tick moves the message', (await pool.query(`SELECT status FROM wa_messages WHERE wamid='wamid.OMNIOUT1'`)).rows[0].status === 'delivered');
  await send('omnio.message.read', { whatsapp: { id: 'wamid.OMNIOUT1', status: 'read', timestamp: '1796893717' } });
  check('Omni\'s own read event moves it to read', (await pool.query(`SELECT status FROM wa_messages WHERE wamid='wamid.OMNIOUT1'`)).rows[0].status === 'read');
  await send('omnio.message.failed', { whatsapp: { id: 'wamid.OMNIOUT1' }, failure_reason: 'x' });
  check('a late failed does not undo a read', (await pool.query(`SELECT status FROM wa_messages WHERE wamid='wamid.OMNIOUT1'`)).rows[0].status === 'read');

  // A message another system sent from the same number: the first tick we hear of it creates the chat message.
  await send('omnio.message.delivered', { whatsapp: { id: 'wamid.OTHERSYS1', timestamp: '1796893800' }, content: { to: `+91${phone}`, body: 'Your receipt' } });
  const other = (await pool.query(`SELECT body, status, direction FROM wa_messages WHERE wamid='wamid.OTHERSYS1'`)).rows;
  check('a message sent by another system through Omni appears with its wording', other.length === 1 && other[0].body === 'Your receipt' && other[0].status === 'delivered' && other[0].direction === 'outbound', other);

  const raw = Buffer.from('{"a":1}'); const t = Math.floor(Date.now() / 1000);
  const sig = (s: string) => `t=${t},v1=${createHmac('sha256', s).update(`${t}.`).update(raw).digest('hex')}`;
  check('a correct signature passes, a wrong one is refused', omniSignatureOk(sig('s'), raw, 's') && !omniSignatureOk(sig('x'), raw, 's'));

  await pool.query(`DELETE FROM wa_conversations WHERE id = $1`, [conv]);
  await pool.end();
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
