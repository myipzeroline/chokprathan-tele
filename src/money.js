/** Money helpers. Amounts travel as exact strings ('1.17', '4000.00'); arithmetic happens in integer cents. */

export const toCents = (amount) => {
  const [int, frac = ''] = String(amount).split('.');
  return Number(int) * 100 + Number(`${frac}00`.slice(0, 2));
};

export const fromCents = (cents) => {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

export function formatMoney(amount, currency) {
  const cents = toCents(amount);
  if (currency === 'KHR') return `៛${Math.round(cents / 100).toLocaleString('en-US')}`;
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Unique amounts handed out to pending payment requests, nearest first.
 * 'down' gives the customer a tiny discount (1.20 -> 1.19, 1.18 ...); 'up' adds a tiny surcharge;
 * 'both' alternates (1.19, 1.21, 1.18, 1.22 ...): twice the slots for the same maximum difference.
 * Round amounts (multiples of 5 cents / 500 riel) are skipped: those are typical menu prices that
 * walk-in customers pay with the static QR, so skipping them keeps online and walk-in payments apart.
 */
export function candidateAmounts(amount, currency, { slots, direction = 'down' }) {
  const base = toCents(amount);
  const step = currency === 'KHR' ? 10_000 : 1; // 100 riel | 1 cent
  const round = currency === 'KHR' ? 50_000 : 5; // 500 riel | 5 cents
  const out = [];
  for (let k = 1; out.length < slots && k <= slots * 4; k++) {
    const options = direction === 'up' ? [base + k * step]
      : direction === 'both' ? [base - k * step, base + k * step]
        : [base - k * step];
    for (const cents of options) {
      if (cents > 0 && cents % round !== 0 && out.length < slots) out.push(fromCents(cents));
    }
    if (direction === 'down' && base - k * step <= 0) break;
  }
  return out;
}
