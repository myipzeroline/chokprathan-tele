import { config, tableNames } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate } from '../src/schema.js';

const pool = createPool(config.db);
try {
  const tables = tableNames();
  const migrated = await migrate(pool, tables, {
    bootstrap: { khqrTemplate: config.intents.khqrTemplate, tgChatIds: config.tg.chatIds, logger: console },
  });
  if (migrated) console.log(`ย้ายร้านเดิมเป็นร้านค้า #${migrated.merchantId} แล้ว`);
  console.log(`OK: ${Object.values(tables).join(', ')} พร้อมใช้งานในฐานข้อมูล ${config.db.database}`);
} finally {
  await pool.end();
}
