/**
 * KHQR (EMVCo merchant-presented QR, Cambodia) helpers.
 *
 * buildDynamicKhqr() turns the shop's printed (static) KHQR into a one-time QR with the amount locked:
 * only tags 01 (static -> dynamic), 53 (currency), 54 (amount) and 99 (creation/expiry time, required
 * by KHQR for dynamic QR) change. The merchant account (tag 29/30) and the PayWay data (tag 62) are
 * copied byte for byte, so the money still goes to the same ABA merchant.
 */
import crypto from 'node:crypto';

const CURRENCY_CODES = { USD: '840', KHR: '116' };
const CODE_TO_CURRENCY = { 840: 'USD', 116: 'KHR' };

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) as 4 upper-case hex chars, as used by EMV QR / KHQR. */
export function crc16(text) {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** "000201..." -> [{ tag: '00', value: '01' }, ...] (top level only). */
export function parseTlv(text) {
  const fields = [];
  let i = 0;
  while (i < text.length) {
    const tag = text.slice(i, i + 2);
    const len = text.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(len)) throw new Error(`invalid KHQR field at position ${i}`);
    const value = text.slice(i + 4, i + 4 + Number(len));
    if (value.length !== Number(len)) throw new Error(`KHQR field ${tag} is truncated`);
    fields.push({ tag, value });
    i += 4 + Number(len);
  }
  return fields;
}

const tlv = (tag, value) => `${tag}${String(value.length).padStart(2, '0')}${value}`;

export function decodeKhqr(text) {
  const fields = parseTlv(String(text).trim());
  const get = (tag) => fields.find((f) => f.tag === tag)?.value ?? null;
  const account = get('30') ?? get('29');
  const sub = account ? Object.fromEntries(parseTlv(account).map((f) => [f.tag, f.value])) : {};
  const last = fields[fields.length - 1];
  const raw = String(text).trim();
  return {
    fields,
    crcValid: last?.tag === '63' && crc16(raw.slice(0, -4)) === last.value.toUpperCase(),
    dynamic: get('01') === '12',
    accountId: sub['00'] ?? null,
    merchantId: sub['01'] ?? null,
    acquirer: sub['02'] ?? null,
    merchantName: get('59'),
    merchantCity: get('60'),
    currency: CODE_TO_CURRENCY[get('53')] ?? null,
    amount: get('54'),
  };
}

/**
 * The account numbers a KHQR names: sub-tag 01 of the merchant account (tag 30, or 29 for individuals) and sub-tag 07
 * of tag 62 (Woori puts the customer's USD account there). Digits only; an unreadable QR names none.
 */
export function accountNumbersOf(text) {
  let fields;
  try {
    fields = parseTlv(String(text ?? '').trim());
  } catch {
    return [];
  }
  const sub = (tag, subTag) => {
    const value = fields.find((f) => f.tag === tag)?.value;
    if (!value) return null;
    try {
      return parseTlv(value).find((f) => f.tag === subTag)?.value ?? null;
    } catch {
      return null;
    }
  };
  const account = fields.some((f) => f.tag === '30') ? sub('30', '01') : sub('29', '01');
  return [account, sub('62', '07')].filter((v) => v != null && /^\d+$/.test(v));
}

/** KHQR amount text: KHR must be whole riel; USD keeps 2 decimals unless whole (same as the Bakong SDK). */
export function formatKhqrAmount(amount, currency) {
  const m = /^(\d+)\.(\d{2})$/.exec(amount);
  if (!m) throw new Error(`amount must look like 12.34 (got "${amount}")`);
  if (currency === 'KHR') {
    if (m[2] !== '00') throw new Error('KHR amounts must be whole riel');
    return m[1];
  }
  return m[2] === '00' ? m[1] : amount;
}

/** Checks that a static KHQR can be used as a template; returns its decoded info. */
export function validateTemplate(template) {
  const info = decodeKhqr(template);
  if (!info.crcValid) throw new Error('KHQR_TEMPLATE: CRC check failed (copy the full text of the QR)');
  if (!info.accountId) throw new Error('KHQR_TEMPLATE: no merchant account (tag 29/30)');
  for (const tag of ['00', '01', '53', '59']) {
    if (!info.fields.some((f) => f.tag === tag)) throw new Error(`KHQR_TEMPLATE: tag ${tag} missing`);
  }
  return info;
}

/**
 * @param {string} template static KHQR of the shop
 * @param {{amount: string, currency: 'USD'|'KHR', createdAt: number, expiresAt: number}} p epoch ms
 * @returns {{ qr: string, md5: string }}
 */
export function buildDynamicKhqr(template, { amount, currency, createdAt, expiresAt }) {
  const info = validateTemplate(template);
  const code = CURRENCY_CODES[currency];
  if (!code) throw new Error(`unsupported currency ${currency}`);
  const created = String(Math.floor(createdAt));
  const expires = String(Math.floor(expiresAt));
  if (created.length !== 13 || expires.length !== 13 || Number(expires) <= Number(created)) {
    throw new Error('expiry must be a 13-digit epoch-ms timestamp after creation');
  }

  const parts = [];
  for (const { tag, value } of info.fields) {
    if (tag === '54' || tag === '99' || tag === '63') continue;
    if (tag === '01') parts.push(tlv('01', '12'));
    else if (tag === '53') parts.push(tlv('53', code), tlv('54', formatKhqrAmount(amount, currency)));
    else parts.push(tlv(tag, value));
  }
  parts.push(tlv('99', tlv('00', created) + tlv('01', expires)));
  const body = `${parts.join('')}6304`;
  const qr = body + crc16(body);
  return { qr, md5: crypto.createHash('md5').update(qr).digest('hex') };
}
