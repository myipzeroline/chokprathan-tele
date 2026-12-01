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
    if (opts.email) {
      await pool.query(`UPDATE ${tables.users} SET email = ? WHERE id = ?`, [opts.email.trim().toLowerCase(), existing.id]);
    }
    await users.setPassword(existing.id, password, { mustChange: true });
    if (opts['reset-2fa']) {
      await pool.query(`UPDATE ${tables.users} SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = ?`, [existing.id]);
    }
    await audit.record({ action: opts['reset-2fa'] ? 'superadmin.reset_password_2fa' : 'superadmin.reset_password', target: existing.email });
    console.log(`✅ รีเซ็ตรหัสผ่าน superadmin (${opts.email ?? existing.email}) แล้ว และออกจากระบบทุกเครื่อง${opts['reset-2fa'] ? ' + ล้าง 2FA' : ''}`);
  } else {
    fail(`มี superadmin อยู่แล้ว (${existing.email}) ระบบมีได้ 1 คน ถ้าลืมรหัสผ่านใช้: npm run superadmin -- --reset`);
  }
  console.log(`\nเข้าสู่ระบบที่ ${signIn}\nรหัสผ่านชั่วคราว (ใช้ได้ครั้งเดียว ต้องเปลี่ยนตอนเข้าครั้งแรก):\n\n    ${password}\n`);
  console.log('หลังเปลี่ยนรหัสผ่าน ระบบจะให้ตั้ง 2FA ด้วยแอป Google Authenticator / 1Password / Authy');
} finally {
  await pool.end();
}
