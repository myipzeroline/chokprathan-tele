// Server-side superadmin recovery (npm run superadmin -- --reset): a new temporary password, optionally a new
// email and no 2FA, signed out everywhere, and logged with old and new values. Against the MariaDB in .env.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform } = await import('./helpers/platform.js');

let P;
let dbOk = true;

before(async () => {
  try {
    P = await startPlatform(`zzsc_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
  }
});

after(async () => {
  if (dbOk) await P.close();
});

test('recovering the superadmin logs the old and new email', async (t) => {
  if (!dbOk) return t.skip();
  const su = await P.ensureSuperadmin();
  await P.pool.query(`UPDATE ${P.tables.users} SET totp_enabled = 1 WHERE id = ?`, [su.id]);
  const fresh = await P.users.recoverSuperadmin({ email: ' New-Root@Example.com ', resetTotp: true, password: 'Temp-password-123' });
  assert.equal(fresh.email, 'new-root@example.com');
  assert.equal(Number(fresh.totp_enabled), 0);
  assert.equal(Number(fresh.must_change_password), 1);
  const [row] = await P.audit.list({ action: 'superadmin.reset_password_2fa' });
  assert.deepEqual(row.changes, { email: ['root@example.com', 'new-root@example.com'], totp_enabled: [true, false] });
  await assert.rejects(
    P.users.recoverSuperadmin({ email: `${'a'.repeat(64)}@${'b'.repeat(130)}.test`, password: 'Temp-password-123' }),
    (err) => err.statusCode === 400,
    'an email the column cannot hold is refused before anything changes',
  );
  assert.equal((await P.users.getById(su.id)).email, 'new-root@example.com');
});
