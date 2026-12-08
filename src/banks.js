/**
 * Banks whose Telegram payment alerts the platform can read. The bank of an account comes from the Bakong account
 * in its KHQR (abaakhppxxx@abaa, wbkhkhppxxx@wbkh); the bank of a message from the Telegram bot that sent it.
 */
export const BANKS = Object.freeze({
  ABA: Object.freeze({ name: 'ABA', bakong: 'abaa' }),
  WOORI: Object.freeze({ name: 'Woori', bakong: 'wbkh' }),
});

/** Woori's alert bot ("Woori WON Alert"): known by this username until its numeric id is pinned (TG_WOORI_SENDER_IDS). */
export const WOORI_BOT_USERNAME = 'Woori_WON_Alert_bot';

/** 'ABA' | 'WOORI' for a decoded KHQR (decodeKhqr), or null for a bank whose alerts cannot be read. */
export function bankOfKhqr(info) {
  const domain = String(info?.accountId ?? '').split('@')[1]?.trim().toLowerCase();
  if (!domain) return null;
  return Object.keys(BANKS).find((code) => BANKS[code].bakong === domain) ?? null;
}

/** 'Woori' for 'WOORI'; an unknown code is shown as it is. */
export const bankName = (code) => BANKS[code]?.name ?? String(code ?? '');
