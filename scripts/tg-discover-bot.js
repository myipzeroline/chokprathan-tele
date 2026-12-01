// Bot mode: which chats the bot is in, whether it is admin there, and who posts the ABA notifications.
// It only PEEKS at pending updates (no offset = nothing confirmed), so the service still stores them later.
import { config } from '../src/config.js';
import { TelegramBotApi } from '../src/telegram-bot.js';
import { looksLikeAba, parseAbaMessage } from '../src/parser.js';

const api = new TelegramBotApi(config.tg.botToken);
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

const me = await api.call('getMe').catch((err) => fail(`TG_BOT_TOKEN ใช้ไม่ได้: ${err.message}`));
console.log(`บอท: @${me.username} (id ${me.id})`);

const hook = await api.call('getWebhookInfo');
if (hook.url) fail(`บอทนี้ตั้ง webhook ไว้ (${hook.url}) จึงใช้กับระบบนี้ไม่ได้: สร้างบอทใหม่สำหรับงานนี้`);

await api.call('setMySettings', { can_communicate_with_bots: true }).then(
  () => console.log('เปิด Bot-to-Bot Communication Mode แล้ว (จำเป็นเพื่อให้เห็นข้อความของบอท ABA)'),
  (err) => console.warn(`เปิด Bot-to-Bot Communication Mode อัตโนมัติไม่ได้ (${err.message}): เปิดเองใน @BotFather`),
);

let updates;
try {
  updates = await api.call('getUpdates', { timeout: 0, limit: 100, allowed_updates: ['message', 'channel_post'] });
} catch (err) {
  fail(err.code === 409 ? 'มีโปรแกรมอื่นกำลังดึงข้อความของบอทนี้อยู่ (เช่น service ที่รันอยู่): หยุดก่อนแล้วลองใหม่'
    : `getUpdates ไม่สำเร็จ: ${err.message}`);
}

const chats = new Map();
for (const u of updates) {
  const msg = u.message ?? u.channel_post;
  if (!msg?.chat) continue;
  const chatId = String(msg.chat.id);
  if (!chats.has(chatId)) {
    chats.set(chatId, {
      title: msg.chat.title ?? msg.chat.username ?? msg.chat.first_name ?? '?',
      type: msg.chat.type,
      senders: new Map(),
    });
  }
  const chat = chats.get(chatId);
  if (msg.migrate_to_chat_id) chat.migratedTo = String(msg.migrate_to_chat_id);
  const text = msg.text ?? msg.caption;
  if (!text || !looksLikeAba(text)) continue;

  const senderId = String(msg.from?.id ?? msg.sender_chat?.id ?? '');
  if (!chat.senders.has(senderId)) {
    chat.senders.set(senderId, {
      name: msg.from
        ? (msg.from.username ? `@${msg.from.username}` : [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' '))
        : msg.sender_chat?.title ?? '?',
      isBot: Boolean(msg.from?.is_bot),
      channelPost: !msg.from && Boolean(msg.sender_chat),
      direct: 0,
      forwarded: 0,
      sample: null,
    });
  }
  const s = chat.senders.get(senderId);
  if (msg.forward_origin || msg.forward_date) s.forwarded++;
  else {
    s.direct++;
    s.sample ??= { text, parsed: parseAbaMessage(text, { receivedAt: new Date(msg.date * 1000) }) };
  }
}

const idHint = (id) => (/^100\d{9,}$/.test(id) ? `id ของกลุ่มต้องติดลบ: น่าจะเป็น -${id}`
  : /^\d+$/.test(id) ? 'id ที่เป็นบวกคือแชทส่วนตัว ส่วน id ของกลุ่มต้องติดลบ (-100...)' : null);
const trusted = [];
let configReady = config.tg.chatIds.length > 0 && config.tg.senderIds.length > 0;
const ids = new Set([...chats.keys(), ...config.tg.chatIds]);
console.log(ids.size ? '' : '\nบอทยังไม่ได้รับข้อความจากกลุ่มไหนเลย');
for (const chatId of ids) {
  let chat = chats.get(chatId);
  if (!chat) {
    const info = await api.call('getChat', { chat_id: chatId }).catch(() => null);
    chat = { title: info?.title ?? info?.username ?? info?.first_name ?? '(หาไม่เจอ)', type: info?.type ?? '?', senders: new Map() };
  }
  let role = 'private';
  if (chat.type !== 'private') {
    role = await api.call('getChatMember', { chat_id: chatId, user_id: me.id })
      .then((m) => m.status, (err) => `เข้าถึงไม่ได้ (${err.message})`);
  }
  const admin = role === 'administrator' || role === 'creator';
  if (config.tg.chatIds.includes(chatId) && !admin) configReady = false;
  console.log(`แชท "${chat.title}" (${chat.type})  chat_id=${chatId}  บอทเป็น: ${role}`);
  if (role.startsWith('เข้าถึงไม่ได้') && idHint(chatId)) console.log(`   ! ${idHint(chatId)}`);
  if (chat.type !== 'private' && !admin && !me.can_read_all_group_messages) {
    console.log('   ! ต้องตั้งบอทเป็น admin ของกลุ่มนี้ ไม่งั้นจะไม่เห็นข้อความของบอท ABA');
  }
  if (chat.migratedTo) console.log(`   ! กลุ่มนี้ถูกอัปเกรดเป็น supergroup แล้ว: chat_id ใหม่คือ ${chat.migratedTo}`);
  for (const [senderId, s] of chat.senders) {
    const kind = s.isBot ? '[bot]' : s.channelPost ? '[channel post]' : '[คนทั่วไป: ห้ามเชื่อถือ]';
    const parsed = s.sample?.parsed;
    console.log(`   ผู้ส่งข้อความแบบ ABA: ${s.name} sender_id=${senderId} ${kind} ส่งเอง ${s.direct} / forward ${s.forwarded}`
      + (parsed ? ` | parse: ${parsed.ok ? `OK (trx ${parsed.tx.trxId}, ${parsed.tx.amount} ${parsed.tx.currency})` : `ไม่ผ่าน (${parsed.reason})`}` : ''));
    if (s.sample) console.log(`   ตัวอย่าง: ${s.sample.text.replace(/\s+/g, ' ').slice(0, 160)}`);
    if ((s.isBot || s.channelPost) && s.direct > 0 && parsed?.ok) trusted.push({ chatId, senderId });
  }
}

for (const id of config.tg.senderIds) {
  const u = await api.call('getChat', { chat_id: id }).catch(() => null);
  console.log(`TG_SENDER_IDS ${id}: ${u ? [u.username && `@${u.username}`, u.first_name ?? u.title].filter(Boolean).join(' ')
    : 'บอทยังไม่รู้จัก id นี้ (ยังไม่เคยเห็นในกลุ่มเดียวกัน)'}`);
}

if (trusted.length) {
  const chatIds = [...new Set(trusted.map((t) => t.chatId))].join(',');
  const senderIds = [...new Set(trusted.map((t) => t.senderId))].join(',');
  const same = chatIds === config.tg.chatIds.join(',') && senderIds === config.tg.senderIds.join(',');
  console.log(same ? '\nค่าใน .env ตรงกับที่พบแล้ว: npm start ได้เลย' : '\nค่าที่แนะนำสำหรับ .env:');
  if (!same) console.log(`TG_CHAT_IDS=${chatIds}\nTG_SENDER_IDS=${senderIds}`);
} else if (configReady) {
  console.log(`
ตั้งค่าถูกต้องแล้ว: บอทเป็น admin ในกลุ่มที่ตั้งไว้ใน TG_CHAT_IDS
ตอนนี้ยังไม่มีแจ้งเตือน ABA ใหม่ในคิว ให้รัน npm start แล้วลองโอนเงินทดสอบ จากนั้นดู log ว่ามี "new transaction"`);
} else {
  console.log(`
ยังไม่เห็นแจ้งเตือน ABA ในคิวของบอท ให้ทำตามนี้:
  1. เพิ่ม @${me.username} เข้ากลุ่มที่บอท ABA ส่งแจ้งเตือน
  2. ตั้ง @${me.username} เป็น admin ของกลุ่ม (ไม่ต้องเปิดสิทธิ์ใดๆ)
  3. รอให้มีแจ้งเตือน ABA ใหม่เข้ากลุ่ม 1 รายการ (ข้อความที่ส่งมาก่อนขั้นที่ 2 บอทมองไม่เห็น)
  4. รัน npm run tg:discover อีกครั้ง (ถ้า service โหมดบอทรันอยู่ ให้หยุดก่อน)
ถ้าแจ้งเตือนเข้าแชทส่วนตัวกับบอท ABA แทนที่จะเป็นกลุ่ม ให้ใช้โหมด user (ดู README)`);
}
process.exit(0);
