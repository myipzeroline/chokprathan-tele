// User mode: finds where ABA notifications arrive (chat id) and who sends them (sender id) -> values for .env
import fs from 'node:fs';
import { config } from '../src/config.js';
import { createTelegramClient } from '../src/telegram.js';
import { looksLikeAba, parseAbaMessage } from '../src/parser.js';

const { tg } = config;
if (!tg.apiId || !tg.apiHash || !fs.existsSync(tg.sessionFile)) {
  console.error('ต้องตั้ง TG_API_ID / TG_API_HASH และ login ก่อน: npm run tg:login');
  process.exit(1);
}

const client = createTelegramClient(tg, fs.readFileSync(tg.sessionFile, 'utf8').trim());
await client.connect();
if (!(await client.checkAuthorization())) {
  console.error('session ใช้ไม่ได้แล้ว: npm run tg:login ใหม่');
  process.exit(1);
}

const dialogs = await client.getDialogs({ limit: 500 });
const chatInfo = new Map(dialogs.map((d) => [d.id?.toString(), {
  title: d.title || d.name || '?',
  type: d.isUser ? 'private' : d.isChannel && !d.isGroup ? 'channel' : 'group',
}]));

const found = new Map();
async function consider(msg) {
  if (!msg?.message || !looksLikeAba(msg.message)) return;
  const chatId = msg.chatId?.toString();
  const senderId = msg.senderId?.toString();
  const key = `${chatId}|${senderId}`;
  let entry = found.get(key);
  if (!entry) {
    const sender = await msg.getSender().catch(() => null);
    entry = {
      chatId,
      senderId,
      count: 0,
      chat: chatInfo.get(chatId) ?? { title: '?', type: '?' },
      senderName: sender?.username ? `@${sender.username}`
        : sender?.title ?? ([sender?.firstName, sender?.lastName].filter(Boolean).join(' ') || '?'),
      isBot: Boolean(sender?.bot),
      verified: Boolean(sender?.verified),
      channelPost: chatId === senderId,
      forwarded: Boolean(msg.fwdFrom),
      sample: msg.message,
      parsed: parseAbaMessage(msg.message, { receivedAt: new Date(msg.date * 1000) }),
    };
    found.set(key, entry);
  }
  entry.count++;
}

for (const term of ['Trx. ID', 'paid by']) {
  try {
    for (const m of await client.getMessages(undefined, { search: term, limit: 100 })) await consider(m);
  } catch (err) {
    console.warn(`ค้นหา "${term}" ไม่สำเร็จ: ${err.message}`);
  }
}
if (!found.size) {
  console.log('ค้นหาแบบ global ไม่เจอ กำลังไล่ดูข้อความล่าสุดของ 40 แชทแรก...');
  for (const d of dialogs.slice(0, 40)) {
    for (const m of await client.getMessages(d.entity, { limit: 30 }).catch(() => [])) await consider(m);
  }
}

if (!found.size) {
  console.log('\nยังไม่พบข้อความแจ้งเตือน ABA ในบัญชีนี้');
  console.log('- ตรวจว่าบัญชีนี้อยู่ในกลุ่ม/แชทที่บอท ABA ส่งแจ้งเตือน และมีรายการเข้ามาอย่างน้อย 1 รายการ');
  console.log('- แชทล่าสุด (id : ชื่อ):');
  for (const d of dialogs.slice(0, 30)) console.log(`    ${d.id?.toString()} : ${d.title || d.name}`);
} else {
  console.log('\nพบข้อความที่เป็นรูปแบบแจ้งเตือน ABA:\n');
  const trusted = [];
  for (const e of found.values()) {
    const trustworthy = (e.isBot || e.channelPost) && !e.forwarded;
    if (trustworthy && e.parsed.ok) trusted.push(e);
    console.log(`แชท   : "${e.chat.title}" (${e.chat.type})  chat_id=${e.chatId}`);
    console.log(`ผู้ส่ง : ${e.senderName}  sender_id=${e.senderId}  `
      + `${e.isBot ? '[bot]' : e.channelPost ? '[channel post]' : '[คนทั่วไป: ห้ามเชื่อถือ]'}${e.verified ? ' [verified]' : ''}`
      + `${e.forwarded ? ' [forwarded]' : ''}`);
    console.log(`จำนวน : ${e.count} ข้อความ | parse: ${e.parsed.ok ? `OK (trx ${e.parsed.tx.trxId}, ${e.parsed.tx.amount} ${e.parsed.tx.currency})` : `ไม่ผ่าน (${e.parsed.reason})`}`);
    console.log(`ตัวอย่าง: ${e.sample.replace(/\s+/g, ' ').slice(0, 160)}\n`);
  }
  if (trusted.length) {
    console.log('ค่าที่แนะนำสำหรับ .env:');
    console.log(`TG_CHAT_IDS=${[...new Set(trusted.map((e) => e.chatId))].join(',')}`);
    console.log(`TG_SENDER_IDS=${[...new Set(trusted.map((e) => e.senderId))].join(',')}`);
  } else {
    console.log('ไม่พบผู้ส่งที่เป็นบอท ABA โดยตรง: ตรวจสอบเองก่อนใส่ TG_SENDER_IDS');
  }
}

await client.destroy();
process.exit(0);
