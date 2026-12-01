// Drops the tables of a demo/test prefix. Refuses to touch the real (unprefixed) tables.
import { config, tableNames } from '../src/config.js';
import { createPool } from '../src/db.js';

const prefix = process.argv[2] ?? '';
if (!/^[A-Za-z0-9_]+$/.test(prefix)) {
  console.error('ระบุ prefix ของตาราง demo เช่น: node scripts/drop-demo.js demo_  (สคริปต์นี้ไม่ลบตารางจริง)');
  process.exit(1);
}
const t = tableNames(prefix);
const pool = createPool(config.db);
try {
  await pool.query(`DROP TABLE IF EXISTS ${Object.values(t).join(', ')}`);
  console.log(`ลบตาราง ${Object.values(t).join(', ')} แล้ว (ตารางจริงไม่ถูกแตะ)`);
} finally {
  await pool.end();
}
