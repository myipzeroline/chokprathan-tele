/**
 * Parser for Woori Bank (Cambodia) "Woori WON Alert" messages (bot @Woori_WON_Alert_bot posting in a group), e.g.
 *   "USD 0.10 is paid via QR Scan by /SOK DARA/Wing Bank (Cambodia) Plc to TEST SHOP on 07-Dec-2026 at 20:26:23/FT26341AA001"
 *
 * Allow-list: a message is a payment only when it matches one of the money-IN forms below as a whole. Money going out
 * and the bot's own notices are recognised and dropped; anything else is "not a payment" (kept for review, never
 * matched). Same transaction shape as parseAbaMessage, plus receiverAccount: the account the money went into, when the
 * message names it.
 */
import { MONTHS, normalizeAmount, normalizeText } from './parser.js';

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const SLASH = String.raw`\s*\/\s*`;
// "on 07-Dec-2026 at 20:26:23/FT26341AA001": local time with year and seconds, then the bank's reference (7 groups)
const WHEN_REF = String.raw`on (\d{1,2})-([A-Z][a-z]{2})-(\d{4}) at (\d{1,2}):(\d{2}):(\d{2})${SLASH}(FT[A-Z0-9]{6,20})\.?$`;

// Case-sensitive on purpose: the bank prints these words exactly so; another wording is left for review.
const FORMS = [
  // live (2026): "USD 0.10 is paid via QR Scan by {account}/{name}/{bank} to {receiver} on …"
  {
    re: new RegExp(String.raw`^(USD|KHR) (${NUM}) is paid via (.+?) by (.*?)${SLASH}(.*?)${SLASH}(.+?) to (.+?) ${WHEN_REF}`),
    pick: (m) => ({ currency: m[1], amount: m[2], via: m[3], payerAccount: m[4], payerName: m[5], payerBank: m[6], receiver: m[7], receiverAccount: null, when: m.slice(8) }),
  },
  // Woori's guide (2022): "Received fund into account {account} KHR 15,000 from QR payment paid by {account}/ {name}/ {bank} to {receiver} on …"
  {
    re: new RegExp(String.raw`^Received fund into account (\d+) (USD|KHR) (${NUM}) from (.+?) paid by (.*?)${SLASH}(.*?)${SLASH}(.+?) to (.+?) ${WHEN_REF}`),
    pick: (m) => ({ receiverAccount: m[1], currency: m[2], amount: m[3], via: m[4], payerAccount: m[5], payerName: m[6], payerBank: m[7], receiver: m[8], when: m.slice(9) }),
  },
  // Woori's guide (2022): "Received fund KHR 20,500 from WBC transfer sent by {account} / {name} on …"
  {
    re: new RegExp(String.raw`^Received fund (USD|KHR) (${NUM}) from (.+?) sent by (.*?)${SLASH}(.+?) ${WHEN_REF}`),
    pick: (m) => ({ currency: m[1], amount: m[2], via: m[3], payerAccount: m[4], payerName: m[5], payerBank: null, receiver: null, receiverAccount: null, when: m.slice(6) }),
  },
];
// money out: "Payment USD 8.00 from account … to …" (guide, 2022), "QR Fund Transfer USD 5.00 from account … to …" (2026)
const OUTGOING_RE = new RegExp(String.raw`^(?:Payment|QR Fund Transfer) (USD|KHR) (${NUM}) from account \S+ to `);
const NOTICE_RE = /\bWoori WON Bot\b|Your Telegram Group ID:/;

const clip = (s, max) => (s == null || !s.trim() ? null : s.trim().slice(0, max));

/** "07", "Dec", "2026", "20", "26", "23" in local (bank) time -> Date, or null when not on the calendar. */
function localTime([day, mon, year, hh, mm, ss], tzOffsetMinutes) {
  const month = MONTHS[mon.toLowerCase()];
  const [d, h, mi, s] = [day, hh, mm, ss].map(Number);
  if (month === undefined || h > 23 || mi > 59 || s > 59) return null;
  const local = new Date(Date.UTC(Number(year), month, d, h, mi, s));
  if (local.getUTCMonth() !== month || local.getUTCDate() !== d) return null; // e.g. 31-Feb
  return new Date(local.getTime() - tzOffsetMinutes * 60_000);
}

export function looksLikeWoori(text) {
  const t = normalizeText(text);
  return /\bis paid via\b/.test(t) || /^Received fund\b/.test(t) || /\/\s*FT[A-Z0-9]{6,20}\.?$/.test(t);
}

/**
 * @returns {{ok: true, tx: object} | {ok: false, reason: 'not_a_payment'|'bad_amount'}
 *   | {ok: false, reason: 'outgoing'|'notice', ignore: true}}
 */
export function parseWooriMessage(text, { tzOffsetMinutes = 420 } = {}) {
  const t = normalizeText(text);
  for (const { re, pick } of FORMS) {
    const m = re.exec(t);
    if (!m) continue;
    const p = pick(m);
    const amount = normalizeAmount(p.amount);
    if (!amount) return { ok: false, reason: 'bad_amount' };
    const ref = p.when[6];
    return {
      ok: true,
      tx: {
        trxId: ref,
        apv: null,
        amount,
        currency: p.currency,
        payerName: clip(p.payerName, 150),
        payerAccount: clip(p.payerAccount, 100),
        method: clip(p.payerBank?.trim() ? `${p.via} · ${p.payerBank.trim()}` : p.via, 100),
        merchant: clip(p.receiver, 150),
        receiverAccount: p.receiverAccount,
        paidAt: localTime(p.when, tzOffsetMinutes),
      },
    };
  }
  if (OUTGOING_RE.test(t)) return { ok: false, reason: 'outgoing', ignore: true };
  if (NOTICE_RE.test(t)) return { ok: false, reason: 'notice', ignore: true };
  return { ok: false, reason: 'not_a_payment' };
}
