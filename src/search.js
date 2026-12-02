// The console's search box, shared by the lists that page on the server.

/**
 * A search box value as SQL terms: a LIKE pattern in which %, _ and ! are plain characters (use it with
 * ESCAPE '!', which works in every sql_mode), and the amount the text names, if it reads as one
 * ("8.88", "$8.88", "៛25,000"). Null for an empty box.
 */
export function searchTerms(q) {
  const text = String(q ?? '').trim();
  if (!text) return null;
  const number = text.replace(/^[$៛]\s*/, '').replace(/,/g, '');
  return {
    like: `%${text.replace(/[!%_]/g, '!$&')}%`,
    amount: /^\d{1,16}(\.\d{1,2})?$/.test(number) ? number : null,
  };
}

/**
 * WHERE part for a search over text columns (OR'ed) and, when the text is an amount, the amount columns.
 * ASCII columns (Trx IDs, order refs) are compared as utf8mb4: case-insensitive, and Thai text in the box
 * cannot hit a collation error.
 */
export function searchSql(q, { text = [], ascii = [], amounts = [] }) {
  const terms = searchTerms(q);
  if (!terms) return null;
  const parts = [
    ...ascii.map((c) => `CONVERT(${c} USING utf8mb4) LIKE ? ESCAPE '!'`),
    ...text.map((c) => `${c} LIKE ? ESCAPE '!'`),
  ];
  const params = parts.map(() => terms.like);
  if (terms.amount != null) {
    for (const c of amounts) {
      parts.push(`${c} = CAST(? AS DECIMAL(18,2))`);
      params.push(terms.amount);
    }
  }
  return { sql: `(${parts.join(' OR ')})`, params };
}
