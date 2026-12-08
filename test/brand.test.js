// The platform's brand, ZEROGATEPAYKH: its two PNGs at /brand/<file> (versioned links, public, not logged), the
// console page (tab title, icon, logo) and the customers' payment page. Pure (no database).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Fastify from 'fastify';
import { BRAND, brandIconPath, brandLogoPath, registerBrand } from '../src/brand.js';
import { registerConsoleStatic } from '../src/console-static.js';
import { isExcludedPath } from '../src/request-log.js';
import { renderPayPage, renderMessagePage } from '../src/paypage.js';

const app = Fastify();
registerBrand(app);
registerConsoleStatic(app);
await app.ready();

test('the brand is ZEROGATEPAYKH with an icon and a logo at versioned links', () => {
  assert.equal(BRAND.name, 'ZEROGATEPAYKH');
  assert.match(brandIconPath(), /^\/brand\/zerogatepaykh-icon\.png\?v=[0-9a-f]{12}$/);
  assert.match(brandLogoPath(), /^\/brand\/zerogatepaykh-logo\.png\?v=[0-9a-f]{12}$/);
});

test('the brand images are public PNGs, cached for good when versioned; nothing else is served', async () => {
  const res = await app.inject({ method: 'GET', url: brandLogoPath() });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.deepEqual(res.rawPayload, fs.readFileSync(new URL('../src/brand/zerogatepaykh-logo.png', import.meta.url)));
  assert.match(res.headers['cache-control'], /immutable/);
  for (const url of ['/brand/other.png', '/brand/..%2Fbrand.js', '/brand/']) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, url);
  }
  assert.equal(isExcludedPath(brandIconPath()), true, 'not written to the request log');
});

test('the console page is titled ZEROGATEPAYKH, with the brand icon and logo', async () => {
  const html = (await app.inject({ method: 'GET', url: '/admin' })).body;
  assert.match(html, /<title>ZEROGATEPAYKH<\/title>/);
  assert.ok(html.includes(`<link rel="icon" href="${brandIconPath()}" type="image/png">`), 'favicon');
  assert.ok(html.includes(`<meta name="brand-logo" content="${brandLogoPath()}">`), 'logo link for the sign-in page');
  assert.doesNotMatch(html, /Payments Console|__BRAND/);
});

test('the payment page and its message page show the ZEROGATEPAYKH logo', () => {
  const state = { status: 'pending', merchant: 'SHOP', order_ref: 'O-1', currency: 'USD', amount: '1.00', pay_amount: '0.99',
    expires_at: Date.now() + 60_000, can_renew: false, return_url: null, paid_at: null };
  const tag = `<img src="${brandLogoPath()}" alt="ZEROGATEPAYKH" width="170" height="42">`;
  assert.ok(renderPayPage({ state, publicId: 'p1', nonce: 'n' }).includes(tag));
  assert.ok(renderMessagePage('Payment request not found', 'n').includes(tag));
});
