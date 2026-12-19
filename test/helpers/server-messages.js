// The Thai texts the server can send to the console (error messages, role/permission/menu labels, the
// platform labels stored in log rows), as dictionary keys: each ${…} of a template becomes {0}, {1}…
import fs from 'node:fs';
import { thaiLiterals } from './thai-literals.js';

export const SERVER_FILES = ['users.js', 'rbac.js', 'console-api.js', 'console-logs.js', 'merchants.js', 'transactions.js',
  'apikeys.js', 'qrdecode.js', 'time.js', 'security.js', 'audit.js', 'webhook.js', 'reports.js', 'shop-admin.js'];

export function serverMessages() {
  const keys = new Set();
  for (const name of SERVER_FILES) {
    const src = fs.readFileSync(new URL(`../../src/${name}`, import.meta.url), 'utf8');
    for (const f of thaiLiterals(src)) {
      if (f.inTemplate) continue; // pieces inside a template's ${} belong to that template's message
      let n = 0;
      keys.add(f.quote === '`' ? f.text.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, () => `{${n++}}`) : f.text);
    }
  }
  return [...keys];
}
