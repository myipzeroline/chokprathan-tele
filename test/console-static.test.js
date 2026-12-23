// The console's files: every module the page loads (app.js, then what it imports) carries its content hash,
// so browsers keep it for good and fetch a new copy only after a deploy changes it. Pure, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const { registerConsoleStatic } = await import('../src/console-static.js');

test('every module the console loads is versioned and cached for good', async () => {
  const app = Fastify();
  registerConsoleStatic(app);
  await app.ready();
  try {
    const html = (await app.inject({ method: 'GET', url: '/admin' })).body;
    const entry = /src="(\/admin\/assets\/app\.js\?v=\w+)"/.exec(html)?.[1];
    assert.ok(entry, 'index.html loads app.js with a version');
    const seen = new Set();
    const queue = [entry];
    while (queue.length) {
      const url = queue.shift();
      if (seen.has(url)) continue;
      seen.add(url);
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, url);
      assert.match(res.headers['cache-control'], /immutable/, `${url} is not cached for good`);
      // console modules only (the example code shown on the API page imports ./node-client.mjs, not a console file)
      for (const m of res.body.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"](\.\/[\w.-]+\.js(?:\?[^'"]*)?)['"]/g)) {
        assert.match(m[1], /\?v=\w+$/, `${url} imports ${m[1]} without a version`);
        const next = new URL(m[1], `http://console${url}`);
        queue.push(next.pathname + next.search);
      }
    }
    const names = [...seen].map((u) => u.split('?')[0].split('/').pop()).sort();
    assert.deepEqual(names, ['app.js', 'i18n.js', 'lang-en.js', 'lang-km.js', 'trend.js']);
  } finally {
    await app.close();
  }
});

test('the console marks a missing value with one dash, "—", never "-"', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../src/console/app.js', import.meta.url), 'utf8');
  const hyphens = [...src.matchAll(/(?:\?|:|return|,)\s*'-'(?=\s*[)}\],;:])/g)].map((m) => src.slice(0, m.index).split('\n').length);
  assert.deepEqual(hyphens, [], `lines with '-' as an empty value: ${hyphens.join(', ')}`);
});

test('a table\'s scroll box keeps what is inside it, so a wide table never makes the whole page wider', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../src/console/app.css', import.meta.url), 'utf8');
  // screen-reader text (.sr-only, .sr) is position:absolute: a scroll box that is not positioned lets it out, and the
  // page becomes as wide as the table (phones then shrink the whole page: the Fees page's last header, 2026-12-23)
  const rule = /(?:^|\})\s*\.table-wrap\s*\{([^}]*)\}/m.exec(css)?.[1] ?? '';
  assert.match(rule, /overflow-x:\s*auto/, '.table-wrap scrolls sideways');
  assert.match(rule, /position:\s*relative/, '.table-wrap needs position:relative');
});
