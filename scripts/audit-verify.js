// Checks the change log's hash chain without changing anything (run on the server):
//   npm run audit:verify
// Exit code 1 when a row was edited, deleted or added outside the app.
import pino from 'pino';
import { config, tableNames } from '../src/config.js';
import { createPool } from '../src/db.js';
import { AuditLog } from '../src/audit.js';

const pool = createPool(config.db);
try {
  const audit = new AuditLog({ pool, tables: tableNames(), logger: pino({ level: 'warn' }), tzOffsetMinutes: config.db.tzOffsetMinutes });
  const r = await audit.verify();
  if (r.ok) {
    console.log(`✅ log ถูกต้อง (ตรวจ ${r.checked} แถว, ล่าสุด #${r.lastId ?? '-'} ${r.lastHash ?? ''})`);
  } else {
    console.error(`❌ พบ log ผิดปกติ ${r.breakCount} แถว (ตรวจทั้งหมด ${r.checked} แถว):`);
    for (const b of r.breaks) console.error(`   #${b.id}  ${b.reason}`);
    if (r.breakCount > r.breaks.length) console.error(`   ... และอีก ${r.breakCount - r.breaks.length} แถว`);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
