/**
 * Parser for ABA payment notifications, e.g.
 *   "$1.00 paid by SOK DARA (*123) on Nov 30, 05:02 PM via ABA PAY at BOU BIBI.
 *    Trx. ID: 100000000000101, APV: 111111."
 *
 * Each field is extracted separately so a small format change only loses that one field.
 * Required for a transaction: amount + currency (in front of "paid by") and a Trx. ID.
 */

export const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const MON = Object.keys(MONTHS).join('|');
const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const CUR = String.raw`\$|៛|USD|KHR`;

// "$1.00 paid by" | "USD 1.00 paid by" | "5,000 KHR paid by"
const AMOUNT_RE = new RegExp(String.raw`(?:(${CUR})\s?(${NUM})|(${NUM})\s?(${CUR}))\s+paid\s+by\s`, 'i');
// Case-sensitive on purpose: ABA writes names in UPPER case and the separators in lower case,
// so a payer called "SOK ON" is not cut at "ON".
const PAYER_RE = /[Pp]aid\s+[Bb]y\s+(.+?)\s+(?:on\s+(?=[A-Za-z]{3}[a-z]*\.?\s+\d)|via\s|at\s)/;
const DATE_RE = new RegExp(
  String.raw`\son\s+(${MON})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*([AP])\.?M\.?)?`,
  'i',
);
const VIA_AT_RE = /\svia\s+(.+?)\s+at\s+(.+?)\.?\s+(?:Trx|TRX|trx)\b/;
const AT_RE = /\sat\s+(.+?)\.?\s+(?:Trx|TRX|trx)\b/;
const TRX_RE = /\bTrx\.?\s*ID\s*[:#.]?\s*([A-Za-z0-9-]{1,40})/i;
const APV_RE = /\bAPV\s*[:#.]?\s*([A-Za-z0-9]{1,20})/i;

const CURRENCY_ALIASES = { $: 'USD', usd: 'USD', '៛': 'KHR', khr: 'KHR', riel: 'KHR' };

export function normalizeCurrency(value) {
  return CURRENCY_ALIASES[String(value ?? '').trim().toLowerCase()] ?? null;
}

/** '1,234.5' -> '1234.50'. Returns null for anything that is not a plain positive money amount. */
export function normalizeAmount(value) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(value ?? '').replace(/,/g, '').trim());
  if (!m) return null;
  const intPart = m[1].replace(/^0+(?=\d)/, '');
  let frac = m[2] ?? '';
  if (frac.length > 2) {
    if (/[1-9]/.test(frac.slice(2))) return null; // more precision than DECIMAL(18,2)
    frac = frac.slice(0, 2);
  }
  if (intPart.length > 16) return null;
  return `${intPart}.${frac.padEnd(2, '0')}`;
}

export function looksLikeAba(text) {
  return /\bpaid\s+by\b/i.test(text) || /\bTrx\.?\s*ID\b/i.test(text);
}

export function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

const clip = (s, max) => (s == null || s === '' ? null : s.trim().slice(0, max));

/** "Nov 30, 05:02 PM" has no year and is local (ABA) time: pick the year from when we received it. */
function buildPaidAt(m, receivedAt, tzOffsetMinutes) {
  const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
  const day = Number(m[2]);
  let hour = Number(m[4]);
  const minute = Number(m[5]);
  if (m[6]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (m[6].toUpperCase() === 'P' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;

  const offsetMs = tzOffsetMinutes * 60_000;
  const make = (year) => {
    const local = new Date(Date.UTC(year, mon, day, hour, minute));
    if (local.getUTCMonth() !== mon || local.getUTCDate() !== day) return null; // e.g. Feb 30
    return new Date(local.getTime() - offsetMs);
  };
  if (m[3]) return make(Number(m[3]));

  const year = new Date(receivedAt.getTime() + offsetMs).getUTCFullYear();
  const sameYear = make(year);
  // A "Dec 31" notification that arrives on Jan 1 belongs to last year (1 day tolerance for clock skew).
  if (sameYear && sameYear.getTime() > receivedAt.getTime() + 86_400_000) return make(year - 1);
  return sameYear;
}

/**
 * @returns {{ok: true, tx: object} | {ok: false, reason: 'not_a_payment'|'no_trx_id'|'bad_amount'}}
 */
export function parseAbaMessage(text, { receivedAt = new Date(), tzOffsetMinutes = 420 } = {}) {
  const t = normalizeText(text);
  // ABA's own notice when an account is linked to the group: not a payment, nothing to review
  if (/\bsuccessfully linked\b.*\bto this Telegram group\b/i.test(t)) return { ok: false, reason: 'notice', ignore: true };

  const am = AMOUNT_RE.exec(t);
  if (!am) return { ok: false, reason: 'not_a_payment' };
  const currency = normalizeCurrency(am[1] ?? am[4]);
  const amount = normalizeAmount(am[2] ?? am[3]);
  if (!currency || !amount) return { ok: false, reason: 'bad_amount' };

  const trx = TRX_RE.exec(t);
  if (!trx) return { ok: false, reason: 'no_trx_id' };

  let payerName = null;
  let payerAccount = null;
  const pm = PAYER_RE.exec(t);
  if (pm) {
    const split = /^(.*?)\s*\(([^()]*)\)$/.exec(pm[1].trim());
    payerName = split ? split[1] : pm[1];
    payerAccount = split ? split[2] : null;
  }

  let method = null;
  let merchant = null;
  const va = VIA_AT_RE.exec(t);
  if (va) {
    [, method, merchant] = va;
  } else {
    const a = AT_RE.exec(t);
    if (a) merchant = a[1];
  }

  const dm = DATE_RE.exec(t);
  return {
    ok: true,
    tx: {
      trxId: trx[1].slice(0, 40),
      apv: clip(APV_RE.exec(t)?.[1], 20),
      amount,
      currency,
      payerName: clip(payerName, 150),
      payerAccount: clip(payerAccount, 100),
      method: clip(method, 100),
      merchant: clip(merchant, 150),
      paidAt: dm ? buildPaidAt(dm, receivedAt, tzOffsetMinutes) : null,
    },
  };
}
