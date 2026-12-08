/**
 * Bank logos (128x128 PNGs in src/logos): served at /banks/<file> for the console, the payment page and the shops'
 * own websites (GET /v1/accounts gives each account's logo_url).
 */
import { BANKS } from './banks.js';
import { loadPngs, pngLink, servePngs } from './png-files.js';

const LOGOS = loadPngs(new URL('./logos/', import.meta.url), Object.values(BANKS).map((b) => b.logo));

/** '/banks/woori.png?v=…' for a bank code (null for a bank without a logo); put a base URL in front for other sites. */
export const bankLogoPath = (code) => pngLink('/banks', LOGOS, BANKS[code]?.logo);

/** Every bank's logo link, by bank code (the console draws its bank badges with these). */
export const bankLogoPaths = () => Object.fromEntries(Object.keys(BANKS).map((code) => [code, bankLogoPath(code)]));

export const registerBankLogos = (app) => servePngs(app, '/banks', LOGOS);
