/**
 * Bank logos (128x128 PNGs in src/logos): served at /banks/<file> for the console, the payment page and the shops'
 * own websites (GET /v1/accounts gives each account's logo_url). Links carry a content hash (?v=), so a versioned
 * link is cached for good and a changed logo gets a new link.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { BANKS } from './banks.js';

const LOGOS = new Map(Object.values(BANKS).map(({ logo }) => {
  const body = fs.readFileSync(new URL(`./logos/${logo}`, import.meta.url));
  return [logo, { body, hash: crypto.createHash('sha256').update(body).digest('hex').slice(0, 12) }];
}));

/** '/banks/woori.png?v=…' for a bank code (null for a bank without a logo); put a base URL in front for other sites. */
export function bankLogoPath(code) {
  const file = BANKS[code]?.logo;
  const logo = file ? LOGOS.get(file) : null;
  return logo ? `/banks/${file}?v=${logo.hash}` : null;
}

/** Every bank's logo link, by bank code (the console draws its bank badges with these). */
export const bankLogoPaths = () => Object.fromEntries(Object.keys(BANKS).map((code) => [code, bankLogoPath(code)]));

export function registerBankLogos(app) {
  app.get('/banks/:file', async (req, reply) => {
    const logo = LOGOS.get(req.params.file);
    if (!logo) return reply.code(404).send({ ok: false, error: 'not_found' });
    return reply.type('image/png').headers({
      'cache-control': req.query?.v === logo.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
      // shops show these on their own websites (bank buttons), so other sites may load them
      'cross-origin-resource-policy': 'cross-origin',
      'content-security-policy': "default-src 'none'",
    }).send(logo.body);
  });
}
