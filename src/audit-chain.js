import crypto from 'node:crypto';

/**
 * Tamper evidence for the change log. Every row stores hash = sha256(previous row's hash + this row's
 * canonical text), so editing or deleting any row breaks the chain from that row on.
 */
export const GENESIS_HASH = '0'.repeat(64);

/** Columns covered by the hash, in a fixed order (adding one later needs a new chain version). */
export const HASHED_FIELDS = [
  'at', 'actor_type', 'actor_id', 'actor_label', 'merchant_id', 'action', 'target', 'ip', 'user_agent',
  'request_id', 'reason', 'changes', 'details',
];
const ID_FIELDS = new Set(['actor_id', 'merchant_id']);

function normalise(field, value) {
  if (value === undefined || value === null) return null;
  if (ID_FIELDS.has(field)) return Number(value);
  return String(value);
}

/** `at` is the stored DATETIME(3) text 'YYYY-MM-DD HH:MM:SS.mmm'; changes/details are the stored JSON text. */
export function canonicalAuditRow(row) {
  return JSON.stringify(HASHED_FIELDS.map((f) => normalise(f, row[f])));
}

export function auditRowHash(prevHash, row) {
  return crypto.createHash('sha256').update(`${prevHash}\n${canonicalAuditRow(row)}`).digest('hex');
}

/**
 * Length cap by characters (code points), like MariaDB utf8mb4 counts them; never splits an emoji.
 * Lone UTF-16 surrogates become U+FFFD first: the driver would store them as "?", and the stored text must be
 * exactly the text that was hashed.
 */
export function truncateChars(value, max) {
  if (value === null || value === undefined) return null;
  const s = String(value).toWellFormed();
  if (s.length <= max) return s;
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max).join('');
}
