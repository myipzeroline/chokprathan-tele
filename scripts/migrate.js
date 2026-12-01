import { config, tableNames } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate } from '../src/schema.js';

const pool = createPool(config.db);
try {
  const tables = tableNames();
  await migrate(pool, tables);
  console.log(`OK: ${Object.values(tables).join(', ')} พร้อมใช้งานในฐานข้อมูล ${config.db.database}`);
} finally {
  await pool.end();
}
