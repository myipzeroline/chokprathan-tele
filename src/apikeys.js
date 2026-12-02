import { apiSignature, ipAllowed, randomToken, safeEqual, sha256hex } from './security.js';
import { userActor, diffChanges } from './audit.js';
import { dbTimeToIso } from './time.js';

export class ApiError extends Error {
  constructor(statusCode, code, message, data) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.data = data;
  }
}

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 300; // requests per key per minute
const FAILURES_SHOWN = 20; // refusals per key per minute that also go to the shop's API log
const IDEM_KEY_RE = /^[A-Za-z0-9_.:-]{8,100}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Merchant API keys. A key = public key id (mk_...) + signing secret (sk_..., shown once, stored encrypted).
 * Every request is signed: X-Api-Key, X-Timestamp (unix seconds), X-Nonce (random, new for every request),
 * X-Signature: v1=HMAC_SHA256(secret, "v1:<ts>:<nonce>:<METHOD>:<path?query>:<sha256(body)>").
 * A nonce is accepted once per key within the time window (replay protection).
 */
export class ApiKeyService {
  #rate = new Map();
  #failures = new Map();
  #lastTouch = new Map();

  constructor({ pool, tables, vault, settings = {}, tzOffsetMinutes, logger, audit }) {
    this.pool = pool;
    this.t = tables;
    this.vault = vault;
    this.skew = settings.apiClockSkewSec ?? 300;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'api-keys' });
    this.audit = audit;
  }

  publicKey = (k) => ({
    id: k.id,
    key_id: k.key_id,
    name: k.name,
    status: k.status,
    ip_allowlist: k.ip_allowlist ? JSON.parse(k.ip_allowlist) : [],
    created_at: dbTimeToIso(k.created_at, this.tz),
    last_used_at: dbTimeToIso(k.last_used_at, this.tz),
    last_used_ip: k.last_used_ip,
    revoked_at: dbTimeToIso(k.revoked_at, this.tz),
  });

  #cleanAllowlist(list) {
    if (list == null) return null;
    const items = (Array.isArray(list) ? list : String(list).split(/[\s,]+/)).map((s) => String(s).trim()).filter(Boolean);
    for (const item of items) {
      if (!/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(item) && !/^[0-9a-f:]+$/i.test(item)) {
        throw new ApiError(400, 'invalid_request', `IP ไม่ถูกต้อง: ${item}`);
      }
    }
    return items.length ? JSON.stringify(items.slice(0, 50)) : null;
  }

  async create(merchantId, { name, ip_allowlist: ipAllowlist }, actor, ip = null) {
    const cleanName = String(name ?? '').trim();
    if (!cleanName || cleanName.length > 100) throw new ApiError(400, 'invalid_request', 'ชื่อ key ต้องยาว 1-100 ตัวอักษร');
    const keyId = `mk_${randomToken(12)}`;
    const secret = `sk_${randomToken(32)}`;
    const res = await this.pool.query(
      `INSERT INTO ${this.t.apiKeys} (merchant_id, key_id, secret_enc, name, ip_allowlist, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
      [merchantId, keyId, this.vault.encrypt(secret), cleanName, this.#cleanAllowlist(ipAllowlist), actor?.id ?? null],
    );
    await this.audit?.record({ actor: userActor(actor), merchantId, action: 'api_key.create', target: keyId, ip });
    const [row] = await this.pool.query(`SELECT * FROM ${this.t.apiKeys} WHERE id = ?`, [res.insertId]);
    return { key: this.publicKey(row), secret };
  }

  async update(merchantId, id, { name, ip_allowlist: ipAllowlist }, actor, ip = null) {
    const find = async () => (await this.pool.query(
      `SELECT * FROM ${this.t.apiKeys} WHERE id = ? AND merchant_id = ? AND status = 'active'`, [id, merchantId]))[0];
    const k = await find();
    if (!k) throw new ApiError(404, 'not_found', 'ไม่พบ key หรือถูกยกเลิกแล้ว');
    const sets = [];
    const params = [];
    if (name !== undefined) {
      const clean = String(name ?? '').trim();
      if (!clean || clean.length > 100) throw new ApiError(400, 'invalid_request', 'ชื่อ key ต้องยาว 1-100 ตัวอักษร');
      sets.push('name = ?');
      params.push(clean);
    }
    if (ipAllowlist !== undefined) {
      sets.push('ip_allowlist = ?');
      params.push(this.#cleanAllowlist(ipAllowlist));
    }
    if (sets.length) await this.pool.query(`UPDATE ${this.t.apiKeys} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    const fresh = await find();
    const changes = diffChanges(this.publicKey(k), this.publicKey(fresh), ['name', 'ip_allowlist']);
    if (changes) await this.audit?.record({ actor: userActor(actor), merchantId, action: 'api_key.update', target: k.key_id, ip, changes });
    return this.publicKey(fresh);
  }

  async list(merchantId) {
    const rows = await this.pool.query(`SELECT * FROM ${this.t.apiKeys} WHERE merchant_id = ? ORDER BY id DESC`, [merchantId]);
    return rows.map(this.publicKey);
  }

  async revoke(merchantId, id, actor, ip = null) {
    const res = await this.pool.query(
      `UPDATE ${this.t.apiKeys} SET status = 'revoked', revoked_at = NOW(3) WHERE id = ? AND merchant_id = ? AND status = 'active'`,
      [id, merchantId],
    );
    if (!res.affectedRows) throw new ApiError(404, 'not_found', 'ไม่พบ key หรือถูกยกเลิกแล้ว');
    await this.audit?.record({
      actor: userActor(actor), merchantId, action: 'api_key.revoke', target: String(id), ip, changes: { status: ['active', 'revoked'] },
    });
  }

  /**
   * Refusals anyone can cause with a known key id (no secret needed) reach the shop's API log only up to
   * FAILURES_SHOWN a minute, so nobody can flood a shop's log; the platform log keeps every one.
   */
  #showFailure(keyId) {
    const now = Date.now();
    const list = (this.#failures.get(keyId) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    list.push(now);
    if (this.#failures.size > 10_000) this.#failures.clear();
    this.#failures.set(keyId, list);
    return list.length <= FAILURES_SHOWN;
  }

  #rateLimited(keyId) {
    const now = Date.now();
    const list = (this.#rate.get(keyId) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    list.push(now);
    this.#rate.set(keyId, list);
    return list.length > RATE_MAX;
  }

  async verifyRequest({ keyId, timestamp, nonce, signature, method, path, rawBody = '', ip }) {
    if (!keyId || !timestamp || !nonce || !signature) {
      throw new ApiError(401, 'missing_signature', 'X-Api-Key, X-Timestamp, X-Nonce and X-Signature headers are required');
    }
    if (!NONCE_RE.test(String(nonce))) throw new ApiError(401, 'bad_nonce', 'X-Nonce: 16-64 random characters A-Z a-z 0-9 _ -');
    const ts = Number(timestamp);
    if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > this.skew) {
      throw new ApiError(401, 'stale_timestamp', `X-Timestamp must be within ${this.skew}s of the server time (unix seconds)`);
    }
    const [key] = await this.pool.query(
      `SELECT k.*, m.status AS merchant_status, m.name AS merchant_name, m.code AS merchant_code
         FROM ${this.t.apiKeys} k JOIN ${this.t.merchants} m ON m.id = k.merchant_id WHERE k.key_id = ?`,
      [String(keyId)],
    );
    if (!key || key.status !== 'active') {
      apiSignature('dummy-secret-for-constant-time', { timestamp: ts, nonce, method, path, body: rawBody });
      throw new ApiError(401, 'invalid_key', 'unknown or revoked API key');
    }
    // refusals once the key is known are attributed to its shop, so the shop's developers see them in the API log
    const refuse = (...args) => Object.assign(new ApiError(...args), { keyRowId: key.id, merchantId: key.merchant_id });
    const refuseAnyone = (...args) => (this.#showFailure(key.key_id) ? refuse(...args) : new ApiError(...args));
    if (key.merchant_status !== 'active') throw refuseAnyone(403, 'merchant_suspended', 'this merchant is suspended');
    if (!ipAllowed(ip, key.ip_allowlist ? JSON.parse(key.ip_allowlist) : [])) {
      throw refuseAnyone(403, 'ip_not_allowed', `requests from ${ip} are not allowed for this key`);
    }
    const expected = apiSignature(this.vault.decrypt(key.secret_enc), { timestamp: ts, nonce, method, path, body: rawBody });
    if (!safeEqual(expected, String(signature))) throw refuseAnyone(401, 'bad_signature', 'signature does not match');
    if (this.#rateLimited(key.key_id)) throw refuse(429, 'rate_limited', `max ${RATE_MAX} requests per minute per key`);
    const fresh = await this.pool.query(`INSERT IGNORE INTO ${this.t.apiNonces} (signature) VALUES (?)`, [sha256hex(`${key.key_id}:${nonce}`)]);
    if (!fresh.affectedRows) throw refuse(401, 'replayed', 'this X-Nonce was already used; send a new random nonce with every request');
    if (Date.now() - (this.#lastTouch.get(key.id) ?? 0) > 60_000) {
      this.#lastTouch.set(key.id, Date.now());
      await this.pool.query(`UPDATE ${this.t.apiKeys} SET last_used_at = NOW(3), last_used_ip = ? WHERE id = ?`, [ip, key.id]);
    }
    return { key, merchant: { id: key.merchant_id, name: key.merchant_name, code: key.merchant_code } };
  }

  /**
   * Runs `work` at most once per (merchant, Idempotency-Key). A retry with the same key and the same request
   * gets the stored answer; the same key with a different request is refused.
   */
  async idempotent(merchantId, idemKey, requestHash, work) {
    if (!IDEM_KEY_RE.test(String(idemKey ?? ''))) {
      throw new ApiError(400, 'idempotency_key_required', 'Idempotency-Key header: 8-100 chars of A-Z a-z 0-9 _ . : -');
    }
    try {
      await this.pool.query(
        `INSERT INTO ${this.t.idempotency} (merchant_id, idem_key, request_hash) VALUES (?, ?, ?)`,
        [merchantId, idemKey, requestHash],
      );
    } catch (err) {
      if (err.errno !== 1062) throw err;
      const [prev] = await this.pool.query(
        `SELECT * FROM ${this.t.idempotency} WHERE merchant_id = ? AND idem_key = ?`, [merchantId, idemKey]);
      if (prev.request_hash !== requestHash) {
        throw new ApiError(422, 'idempotency_key_reused', 'this Idempotency-Key was used for a different request');
      }
      if (prev.status_code == null) throw new ApiError(409, 'request_in_progress', 'the first request with this key is still running');
      return { status: prev.status_code, body: JSON.parse(prev.response), replayed: true };
    }
    let result;
    try {
      result = await work();
    } catch (err) {
      if (err.statusCode && err.statusCode < 500) {
        result = { status: err.statusCode, body: { ok: false, error: err.code, message: err.message, ...(err.data && { data: err.data }) } };
      } else {
        await this.pool.query(`DELETE FROM ${this.t.idempotency} WHERE merchant_id = ? AND idem_key = ?`, [merchantId, idemKey]);
        throw err;
      }
    }
    await this.pool.query(
      `UPDATE ${this.t.idempotency} SET status_code = ?, response = ? WHERE merchant_id = ? AND idem_key = ?`,
      [result.status, JSON.stringify(result.body), merchantId, idemKey],
    );
    return { ...result, replayed: false };
  }

  async cleanup() {
    await this.pool.query(`DELETE FROM ${this.t.apiNonces} WHERE created_at < NOW(3) - INTERVAL ? SECOND`, [this.skew * 2 + 60]);
    await this.pool.query(`DELETE FROM ${this.t.idempotency} WHERE created_at < NOW(3) - INTERVAL 24 HOUR`);
  }
}
