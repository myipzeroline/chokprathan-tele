/**
 * Security primitives: password hashing (scrypt), encryption at rest (AES-256-GCM), random tokens,
 * TOTP two-factor codes (RFC 6238) and the HMAC signature used by the merchant API.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT = { N: 32768, r: 8, p: 1, len: 32, maxmem: 96 * 1024 * 1024 };

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/** RFC 9562 UUID version 7: 48-bit millisecond time + 74 random bits (sortable by creation time, practically unique). */
export function uuidv7(now = Date.now()) {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70; // version 7
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const sha256hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- passwords ----------

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(String(password).normalize('NFKC'), salt, SCRYPT.len, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(actual, expected);
}

let dummyHash = null;
/** Same cost as a real check, so "no such user" and "wrong password" take the same time. */
export async function dummyPasswordCheck() {
  dummyHash ??= await hashPassword(randomToken());
  await verifyPassword('not-the-password', dummyHash);
}

export function passwordProblem(password) {
  const pw = String(password ?? '');
  if (pw.length < 10) return 'รหัสผ่านต้องยาวอย่างน้อย 10 ตัวอักษร';
  if (pw.length > 200) return 'รหัสผ่านยาวเกินไป';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'รหัสผ่านต้องมีทั้งตัวอักษรและตัวเลข';
  return null;
}

/** Readable one-time password for new users (they must change it at first sign-in). */
export function temporaryPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(14);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${out.slice(0, 7)}-${out.slice(7)}7`;
}

// ---------- encryption at rest ----------

export function createVault(masterKeyBase64) {
  const key = Buffer.from(String(masterKeyBase64 ?? ''), 'base64');
  if (key.length !== 32) throw new Error('MASTER_KEY must be 32 random bytes in base64 (npm run genkey)');
  return {
    encrypt(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
      return ['v1', iv.toString('base64url'), body.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
    },
    decrypt(blob) {
      const [version, iv, body, tag] = String(blob ?? '').split('.');
      if (version !== 'v1' || !iv || !body || !tag) throw new Error('unreadable encrypted value');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
    },
  };
}

// ---------- TOTP (Google Authenticator & co.) ----------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export function totpAt(secret, step, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const offset = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

/**
 * Returns the matched time step, or null. Pass lastStep to refuse a code that was already used
 * (a TOTP code must never be accepted twice).
 */
export function verifyTotp(secret, code, { now = Date.now(), window = 1, lastStep = null } = {}) {
  const given = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const current = Math.floor(now / 30_000);
  for (let w = -window; w <= window; w++) {
    const step = current + w;
    if (lastStep != null && step <= lastStep) continue;
    if (safeEqual(totpAt(secret, step), given)) return step;
  }
  return null;
}

export const otpauthUri = ({ secret, account, issuer }) =>
  `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

// ---------- merchant API request signatures ----------

/** v1=HMAC_SHA256(secret, "v1:<unix ts>:<nonce>:<METHOD>:<path?query>:<sha256 hex of raw body>") */
export function apiSignature(secret, { timestamp, nonce, method, path, body = '' }) {
  const base = `v1:${timestamp}:${nonce}:${String(method).toUpperCase()}:${path}:${sha256hex(body)}`;
  return `v1=${crypto.createHmac('sha256', secret).update(base).digest('hex')}`;
}

/** Is `ip` inside one of the allowlist entries ("1.2.3.4" or "1.2.3.0/24", IPv4 or IPv6 exact)? */
export function ipAllowed(ip, allowlist) {
  if (!allowlist || !allowlist.length) return true;
  const addr = String(ip ?? '').replace(/^::ffff:/, '');
  return allowlist.some((entry) => {
    const [net, bitsText] = String(entry).trim().split('/');
    if (!bitsText) return net === addr;
    const toInt = (v4) => v4.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(net) || !/^\d+\.\d+\.\d+\.\d+$/.test(addr)) return false;
    const bits = Number(bitsText);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (toInt(net) & mask) === (toInt(addr) & mask);
  });
}
