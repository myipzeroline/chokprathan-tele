// Prints a new MASTER_KEY (32 random bytes, base64). Put it in .env ONCE and keep a copy somewhere safe:
// it encrypts API secrets, webhook secrets and 2FA secrets in the database. Losing or changing it makes
// them unreadable (merchants would have to create new API keys / webhook secrets, users re-do 2FA).
import crypto from 'node:crypto';

console.log(`MASTER_KEY=${crypto.randomBytes(32).toString('base64')}`);
