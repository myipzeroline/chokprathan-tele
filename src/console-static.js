import crypto from 'node:crypto';
import { brandIconPath, brandLogoPath } from './brand.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'console');
const EXAMPLES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples');
const EXAMPLE_FILES = ['node-client.mjs', 'php-client.php'];
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
// static and dynamic imports of another console module: import … from './x.js' / import('./x.js')
const IMPORT_RE = /(\bfrom\s*|\bimport\s*\(\s*)(['"])\.\/([\w.-]+\.js)\2/g;

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:", "connect-src 'self'",
  "font-src 'self'", "manifest-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

/**
 * Console single-page app: static files only (no data in the HTML), loaded once into memory.
 * Assets are referenced with a content hash, so they can be cached forever and still update on deploy.
 */
export function registerConsoleStatic(app) {
  const raw = new Map();
  for (const name of fs.readdirSync(DIR)) if (TYPES[path.extname(name)]) raw.set(name, fs.readFileSync(path.join(DIR, name)));
  // a module's imports of other console modules get the target's hash too, so everything the page loads is
  // versioned and cacheable for good; files are hashed after their imports (a changed dictionary changes
  // i18n.js's URL, which changes app.js's URL, which changes the page)
  const assets = new Map();
  const build = (name, chain = []) => {
    if (assets.has(name)) return assets.get(name);
    if (chain.includes(name)) throw new Error(`console modules import each other: ${[...chain, name].join(' -> ')}`);
    let body = raw.get(name);
    if (name.endsWith('.js')) {
      body = Buffer.from(body.toString('utf8').replace(IMPORT_RE, (whole, lead, quote, target) => (raw.has(target)
        ? `${lead}${quote}./${target}?v=${build(target, [...chain, name]).hash}${quote}`
        : whole)));
    }
    const asset = { body, type: TYPES[path.extname(name)], hash: crypto.createHash('sha256').update(body).digest('hex').slice(0, 12) };
    assets.set(name, asset);
    return asset;
  };
  for (const name of raw.keys()) build(name);
  const brandLinks = { icon: brandIconPath(), logo: brandLogoPath() }; // the platform's brand, served at /brand/
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8')
    .replace(/__ASSET:([\w.-]+)__/g, (_, name) => `/admin/assets/${name}?v=${assets.get(name)?.hash ?? '0'}`)
    .replace(/__BRAND:(icon|logo)__/g, (_, name) => brandLinks[name]);

  const page = async (req, reply) => reply
    .headers({ 'cache-control': 'no-store', 'content-security-policy': CSP, 'x-robots-tag': 'noindex' })
    .type('text/html; charset=utf-8')
    .send(html);
  app.get('/admin', page);
  app.get('/admin/', page);

  // ready-made API clients for shops' developers (the same files as examples/ in the repository)
  const examples = new Map();
  for (const name of EXAMPLE_FILES) {
    try {
      examples.set(name, fs.readFileSync(path.join(EXAMPLES_DIR, name)));
    } catch { /* not deployed: the console just shows the code inline */ }
  }
  app.get('/admin/examples/:name', async (req, reply) => {
    const body = examples.get(req.params.name);
    if (!body) return reply.code(404).send({ ok: false, error: 'not_found' });
    return reply
      .type('text/plain; charset=utf-8')
      .headers({ 'content-disposition': `attachment; filename="${req.params.name}"`, 'cache-control': 'no-cache' })
      .send(body);
  });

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
