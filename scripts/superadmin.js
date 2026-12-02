// The one superadmin account (run on the server):
//   npm run superadmin -- --email you@example.com [--name "Your Name"]   create it
//   npm run superadmin -- --reset [--reset-2fa] [--email new@example.com] lost password / phone
// A one-time password is printed; it must be changed at the first sign-in, then 2FA must be set up.
import pino from 'pino';
import { parseArgs } from 'node:util';
import { config, tableNames } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate } from '../src/schema.js';
import { createVault, temporaryPassword } from '../src/security.js';
import { AuditLog } from '../src/audit.js';
import { UserService } from '../src/users.js';

const { values: opts } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    reset: { type: 'boolean', default: false },
    'reset-2fa': { type: 'boolean', default: false },
  },
});
const fail = (msg) => {
  console.error(`❌ ${msg}`);
  process.exit(1);
};

let vault;
try {
  vault = createVault(config.security.masterKey);
} catch (err) {
  fail(`MASTER_KEY: ${err.message} (สร้างด้วย npm run genkey แล้วใส่ใน .env)`);
}
const logger = pino({ level: 'warn' });
const tables = tableNames();
const pool = createPool(config.db);
const tz = config.db.tzOffsetMinutes;
try {
  await migrate(pool, tables, { bootstrap: { khqrTemplate: config.intents.khqrTemplate, tgChatIds: config.tg.chatIds, logger } });
  const audit = new AuditLog({ pool, tables, logger, tzOffsetMinutes: tz });
  const users = new UserService({ pool, tables, vault, settings: config.security, tzOffsetMinutes: tz, logger, audit });
  const existing = await users.superadmin();
  const password = temporaryPassword();
  const signIn = `${config.http.publicBaseUrl.replace(/\/+$/, '')}/admin`;

  if (!existing) {
    if (!opts.email) fail('ระบุอีเมล: npm run superadmin -- --email you@example.com');
    const user = await users.createSuperadmin({ email: opts.email, name: opts.name ?? 'Superadmin', password });
    await users.setPassword(user.id, password, { mustChange: true });
    console.log(`✅ สร้าง superadmin แล้ว: ${user.email}`);
  } else if (opts.reset) {
    const su = await users.recoverSuperadmin({ email: opts.email ?? null, resetTotp: opts['reset-2fa'], password }).catch((err) => fail(err.message));
    console.log(`✅ รีเซ็ตรหัสผ่าน superadmin (${su.email}) แล้ว และออกจากระบบทุกเครื่อง${opts['reset-2fa'] ? ' + ล้าง 2FA' : ''}`);
  } else {
    fail(`มี superadmin อยู่แล้ว (${existing.email}) ระบบมีได้ 1 คน ถ้าลืมรหัสผ่านใช้: npm run superadmin -- --reset`);
  }
  console.log(`\nเข้าสู่ระบบที่ ${signIn}\nรหัสผ่านชั่วคราว (ใช้ได้ครั้งเดียว ต้องเปลี่ยนตอนเข้าครั้งแรก):\n\n    ${password}\n`);
  console.log('หลังเปลี่ยนรหัสผ่าน ระบบจะให้ตั้ง 2FA ด้วยแอป Google Authenticator / 1Password / Authy');
} finally {
  await pool.end();
}
