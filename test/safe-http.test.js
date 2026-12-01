import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isPublicAddress, safePost } from '../src/safe-http.js';

test('private, local and metadata addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::',
    'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:a00:1', '224.0.0.1', 'not-an-ip']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['1.1.1.1', '139.59.96.78', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
});

test('webhook POST refuses private targets (also via DNS) and plain http; never follows redirects', async () => {
  await assert.rejects(safePost('https://127.0.0.1/hook', { body: '{}' }), (err) => err.code === 'EPRIVATE');
  await assert.rejects(safePost('https://[::ffff:7f00:1]/hook', { body: '{}' }), (err) => err.code === 'EPRIVATE');
  await assert.rejects(safePost('https://localhost:9/hook', { body: '{}' }), (err) => err.code === 'EPRIVATE');
  await assert.rejects(safePost('http://example.com/hook', { body: '{}' }), /must use https/);

  // with allowPrivate (local testing only) it works, and a redirect is reported, not followed
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/moved') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(body === '{"a":1}' ? 204 : 400);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await safePost(`${base}/hook`, { body: '{"a":1}', headers: { 'content-type': 'application/json' }, allowPrivate: true }), { ok: true, status: 204 });
    assert.deepEqual(await safePost(`${base}/moved`, { body: '{}', allowPrivate: true }), { ok: false, status: 302 });
    assert.deepEqual(seen, ['/hook', '/moved']);
  } finally {
    server.close();
  }
});
