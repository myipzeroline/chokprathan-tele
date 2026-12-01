// One-time interactive login of the Telegram account that can see the ABA bot messages.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { config } from '../src/config.js';
import { createTelegramClient } from '../src/telegram.js';

const { tg } = config;
if (!tg.apiId || !tg.apiHash) {
  console.error('ใส่ TG_API_ID และ TG_API_HASH ใน .env ก่อน (สร้างได้ที่ https://my.telegram.org > API development tools)');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q) => (await rl.question(q)).trim();
const client = createTelegramClient(tg, '');

await client.start({
  phoneNumber: () => ask('เบอร์โทรของบัญชี Telegram (เช่น +855xxxxxxxx / +66xxxxxxxxx): '),
  phoneCode: () => ask('รหัสยืนยันที่ Telegram ส่งมา: '),
  password: () => ask('รหัสผ่าน 2FA (ถ้าไม่ได้ตั้งไว้ให้กด Enter): '),
  onError: (err) => console.error('ผิดพลาด:', err.message),
});

fs.mkdirSync(path.dirname(tg.sessionFile), { recursive: true });
fs.writeFileSync(tg.sessionFile, String(client.session.save()), { mode: 0o600 });
const me = await client.getMe();
console.log(`\nเข้าสู่ระบบสำเร็จ: ${me.firstName ?? ''} (@${me.username ?? '-'})`);
console.log(`บันทึก session ไว้ที่ ${tg.sessionFile} (ไฟล์นี้ = สิทธิ์เข้าบัญชี Telegram ห้ามแชร์)`);
console.log('ขั้นต่อไป: npm run tg:discover');
rl.close();
await client.destroy();
process.exit(0);
