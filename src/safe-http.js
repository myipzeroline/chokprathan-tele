import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

// Addresses a merchant-controlled URL must never reach (SSRF): this server, the private network, cloud
// metadata endpoints, multicast and reserved ranges.
const blocked = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, bits, 'ipv4');
// (IPv4-mapped IPv6 is unwrapped in isPublicAddress: a ::ffff:0:0/96 rule here would match every IPv4 address)
for (const [addr, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]]) {
  blocked.addSubnet(addr, bits, 'ipv6');
}

export function isPublicAddress(address) {
  const ip = String(address).replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPublicAddress(mapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hexMapped) {
    const [hi, lo] = [parseInt(hexMapped[1], 16), parseInt(hexMapped[2], 16)];
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const family = net.isIP(ip);
  if (!family) return false;
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

class PrivateAddressError extends Error {
  constructor(address) {
    super(`refused: the webhook host points to a private or local address (${address})`);
    this.code = 'EPRIVATE';
  }
}

/** DNS lookup that refuses private answers; used at connect time, so DNS rebinding cannot slip through. */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad) return callback(new PrivateAddressError(bad.address));
    if (options?.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/**
 * POST for merchant-controlled URLs (webhooks): public addresses only (unless allowPrivate, for local
 * testing), no redirects followed, bounded time and response size. Resolves to { ok, status }.
 */
export function safePost(url, { headers = {}, body = '', timeoutMs = 10_000, allowPrivate = false } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error('invalid URL'));
      return;
    }
    if (target.protocol !== 'https:' && !(allowPrivate && target.protocol === 'http:')) {
      reject(new Error('webhook URL must use https'));
      return;
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && net.isIP(host) && !isPublicAddress(host)) {
      reject(new PrivateAddressError(host));
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(target, {
      method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      timeout: timeoutMs,
      ...(allowPrivate ? {} : { lookup: guardedLookup }),
    }, (res) => {
      let seen = 0;
      res.on('data', (chunk) => {
        seen += chunk.length;
        if (seen > 64 * 1024) res.destroy(); // we never need the body
      });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
      res.on('close', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
      res.on('error', () => resolve({ ok: false, status: res.statusCode }));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
