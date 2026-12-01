import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'console');
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:", "connect-src 'self'",
  "font-src 'self'", "manifest-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

/**
 * Console single-page app: static files only (no data in the HTML), loaded once into memory.
 * Assets are referenced with a content hash, so they can be cached forever and still update on deploy.
 */
export function registerConsoleStatic(app) {
  const assets = new Map();
  for (const name of fs.readdirSync(DIR)) {
    const ext = path.extname(name);
    if (!TYPES[ext]) continue;
    const body = fs.readFileSync(path.join(DIR, name));
    assets.set(name, { body, type: TYPES[ext], hash: crypto.createHash('sha256').update(body).digest('hex').slice(0, 12) });
  }
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8')
    .replace(/__ASSET:([\w.-]+)__/g, (_, name) => `/admin/assets/${name}?v=${assets.get(name)?.hash ?? '0'}`);

  const page = async (req, reply) => reply
    .headers({ 'cache-control': 'no-store', 'content-security-policy': CSP, 'x-robots-tag': 'noindex' })
    .type('text/html; charset=utf-8')
    .send(html);
  app.get('/admin', page);
  app.get('/admin/', page);

  app.get('/admin/assets/:name', {
    schema: { params: { type: 'object', properties: { name: { type: 'string', pattern: '^[\\w.-]{1,60}$' } } } },
  }, async (req, reply) => {
    const asset = assets.get(req.params.name);
    if (!asset) return reply.code(404).send({ ok: false, error: 'not_found' });
    return reply
      .headers({ 'cache-control': req.query?.v === asset.hash ? 'public, max-age=31536000, immutable' : 'no-cache' })
      .type(asset.type)
      .send(asset.body);
  });
}
