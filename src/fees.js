/**
 * Platform fees: a % of each received payment, the superadmin's alone. Every shop pays the platform default
 * (pf_settings fee_rate) unless the superadmin gave it its own rate (pf_merchants.fee_rate). Each payment keeps the
 * fee worked out when it reached its shop (aba_transactions.fee, NULL = none), so a later change never rewrites
 * earlier payments.
 */

/** The default rate a fresh install starts with, in % (the user's rate for every shop, 2026-12-06). */
export const INITIAL_FEE_RATE = '0.800';
/** Highest rate accepted, in %: a typo guard. */
export const FEE_RATE_MAX = 20;

/** SQL: the platform default rate in % (0 when the setting is missing). */
export const defaultRateSql = (t) => `COALESCE((SELECT CAST(value AS DECIMAL(6,3)) FROM ${t.settings} WHERE name = 'fee_rate'), 0)`;

/**
 * SQL: the fee shop m charges for payment x: its amount times the shop's rate (its own, else the platform default),
 * rounded half up per payment to cents (USD) or whole riel (KHR).
 */
export function feeOf(t, x, m) {
  const rate = `COALESCE(${m}.fee_rate, ${defaultRateSql(t)})`;
  return `CASE ${x}.currency WHEN 'KHR' THEN ROUND(${x}.amount * ${rate} / 100, 0) WHEN 'USD' THEN ROUND(${x}.amount * ${rate} / 100, 2) END`;
}
