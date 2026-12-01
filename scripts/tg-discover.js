// npm run tg:discover            -> bot mode if TG_BOT_TOKEN is set, otherwise user mode
// npm run tg:discover -- user    -> force a mode (bot | user)
import { config } from '../src/config.js';

const mode = process.argv[2] ?? (config.tg.botToken ? 'bot' : config.tg.apiId ? 'user' : null);
if (mode === 'bot') await import('./tg-discover-bot.js');
else if (mode === 'user') await import('./tg-discover-user.js');
else {
  console.error('ใส่ TG_BOT_TOKEN (แนะนำ) หรือ TG_API_ID / TG_API_HASH ใน .env ก่อน (ดู README)');
  process.exit(1);
}
