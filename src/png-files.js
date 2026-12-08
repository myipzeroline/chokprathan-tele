/**
 * Public PNG files (bank logos, the platform's brand): read once, linked with a short content hash (?v=), so a
 * versioned link is cached for good and a changed picture gets a new link. Other sites may show them.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

/** file -> { body, hash } for the given files of a folder (a URL ending in "/"). */
export function loadPngs(dirUrl, files) {
  return new Map(files.map((file) => {
    const body = fs.readFileSync(new URL(file, dirUrl));
    return [file, { body, hash: crypto.createHash('sha256').update(body).digest('hex').slice(0, 12) }];
  }));
}

/** '<prefix>/<file>?v=<hash>', or null for a file that is not in the set. */
export function pngLink(prefix, set, file) {
  const png = file ? set.get(file) : null;
  return png ? `${prefix}/${file}?v=${png.hash}` : null;
}

/** GET <prefix>/:file for the files of the set (anything else: 404). */
export function servePngs(app, prefix, set) {
  app.get(`${prefix}/:file`, async (req, reply) => {
    const png = set.get(req.params.file);
    if (!png) return reply.code(404).send({ ok: false, error: 'not_found' });
    return reply.type('image/png').headers({
      'cache-control': req.query?.v === png.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
      'cross-origin-resource-policy': 'cross-origin', // shops show them on their own websites
      'content-security-policy': "default-src 'none'",
    }).send(png.body);
  });
}
