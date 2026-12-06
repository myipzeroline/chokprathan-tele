/**
 * Platform fees: a fixed amount per received payment, set per shop and currency by the superadmin only
 * (pf_merchants.fee_usd / fee_khr, NULL = not set). Each payment keeps the fee of its shop at the moment it
 * reached that shop (aba_transactions.fee, NULL = none), so a later change never rewrites earlier payments.
 */

/** SQL: the fee shop m charges for payment x (NULL when the shop has none set for that currency). */
export const feeOf = (x, m) => `CASE ${x}.currency WHEN 'USD' THEN ${m}.fee_usd WHEN 'KHR' THEN ${m}.fee_khr END`;

/** Highest fee per payment accepted: a typo guard (about $100 either way). */
export const FEE_MAX = { USD: 100, KHR: 400_000 };
