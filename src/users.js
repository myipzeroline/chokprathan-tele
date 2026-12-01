import {
  hashPassword, verifyPassword, dummyPasswordCheck, passwordProblem, temporaryPassword, randomToken, sha256hex,
  newTotpSecret, verifyTotp, otpauthUri,
} from './security.js';
import { resolveRole, canAssign, permissionsOf } from './rbac.js';
import { userActor } from './audit.js';
import { toDbTime, dbTimeToIso, fromDbTime } from './time.js';

export class AuthError extends Error {
  constructor(statusCode, code, message, data) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.data = data;
  }
}

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;
const IP_WINDOW_MS = 15 * 60_000;
const IP_MAX_ATTEMPTS = 30;
const MFA_MAX_ATTEMPTS = 5;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,180}\.[^\s@]{2,}$/;
const bad = (msg) => new AuthError(400, 'invalid_request', msg);

/** Users, sessions, passwords and two-factor authentication for the console. */
export class UserService {
  #ipAttempts = new Map();
  #mfaFails = new Map();

  constructor({ pool, tables, vault, settings = {}, tzOffsetMinutes, logger, audit, issuer = 'ABA Payments' }) {
    this.pool = pool;
    this.t = tables;
    this.vault = vault;
    this.s = { sessionIdleMin: 30, sessionMaxHours: 12, ...settings };
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'users' });
    this.audit = audit;
    this.issuer = issuer;
  }

  #db(date) {
    return toDbTime(date, this.tz);
  }

  publicUser = (u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    is_superadmin: Boolean(u.is_superadmin),
    merchant_id: u.merchant_id,
    role: u.is_superadmin ? 'superadmin' : u.role,
    permissions: [...permissionsOf(u)],
    custom_permissions: u.role === 'custom' ? JSON.parse(u.permissions || '[]') : undefined,
    status: u.status,
    totp_enabled: Boolean(u.totp_enabled),
    must_change_password: Boolean(u.must_change_password),
    last_login_at: dbTimeToIso(u.last_login_at, this.tz),
    created_at: dbTimeToIso(u.created_at, this.tz),
  });

  async getById(id) {
    const [u] = await this.pool.query(`SELECT * FROM ${this.t.users} WHERE id = ?`, [id]);
    return u ?? null;
  }

  async #byEmail(email) {
    const [u] = await this.pool.query(`SELECT * FROM ${this.t.users} WHERE email = ?`, [email]);
    return u ?? null;
  }

  async superadmin() {
    const [u] = await this.pool.query(`SELECT * FROM ${this.t.users} WHERE is_superadmin = 1`);
    return u ?? null;
  }

  #cleanEmail(email) {
    const e = String(email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(e)) throw bad('อีเมลไม่ถูกต้อง');
    return e;
  }

  #cleanName(name) {
    const n = String(name ?? '').trim();
    if (!n || n.length > 150) throw bad('ชื่อต้องยาว 1-150 ตัวอักษร');
    return n;
  }

  // ---------- accounts ----------

  async createSuperadmin({ email, name, password }) {
    const problem = passwordProblem(password);
    if (problem) throw bad(problem);
    if (await this.superadmin()) throw new AuthError(409, 'superadmin_exists', 'มี superadmin อยู่แล้ว (มีได้ 1 คน)');
    const hash = await hashPassword(password);
    const res = await this.pool.query(
      `INSERT INTO ${this.t.users} (email, name, password_hash, is_superadmin) VALUES (?, ?, ?, 1)`,
      [this.#cleanEmail(email), this.#cleanName(name), hash],
    );
    await this.audit?.record({ action: 'superadmin.create', target: email });
    return this.getById(res.insertId);
  }

  /** Server-side recovery (CLI only): new password, unlock, sign out everywhere. */
  async setPassword(userId, password, { mustChange = false } = {}) {
    const problem = passwordProblem(password);
    if (problem) throw bad(problem);
    await this.pool.query(
      `UPDATE ${this.t.users} SET password_hash = ?, must_change_password = ?, failed_logins = 0, locked_until = NULL WHERE id = ?`,
      [await hashPassword(password), mustChange ? 1 : 0, userId],
    );
    await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ?`, [userId]);
  }

  #assertScope(actor, merchantId) {
    if (actor.is_superadmin) return;
    if (!merchantId || actor.merchant_id !== merchantId) throw new AuthError(404, 'not_found', 'ไม่พบข้อมูล');
  }

  async listUsers(merchantId) {
    const rows = merchantId == null
      ? await this.pool.query(`SELECT * FROM ${this.t.users} ORDER BY is_superadmin DESC, merchant_id, id`)
      : await this.pool.query(`SELECT * FROM ${this.t.users} WHERE merchant_id = ? ORDER BY id`, [merchantId]);
    return rows.map(this.publicUser);
  }

  async createUser({ merchantId, email, name, role, permissions }, actor, ip = null) {
    this.#assertScope(actor, merchantId);
    if (!merchantId) throw bad('ต้องระบุร้านค้า');
    const resolved = resolveRole(role, permissions);
    const requested = resolved.permissions ?? null;
    if (!canAssign(actor, resolved.role, requested)) {
      throw new AuthError(403, 'cannot_assign', 'คุณให้สิทธิ์เกินกว่าที่ตัวเองมีไม่ได้');
    }
    const temp = temporaryPassword();
    const values = [this.#cleanEmail(email), this.#cleanName(name), await hashPassword(temp), merchantId, resolved.role, requested];
    let res;
    try {
      res = await this.pool.query(
        `INSERT INTO ${this.t.users} (email, name, password_hash, merchant_id, role, permissions, must_change_password)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        values,
      );
    } catch (err) {
      if (err.errno === 1062) throw new AuthError(409, 'email_taken', 'อีเมลนี้มีผู้ใช้แล้ว');
      throw err;
    }
    await this.audit?.record({ actor: userActor(actor), merchantId, action: 'user.create', target: values[0], ip, details: { role: resolved.role } });
    return { user: this.publicUser(await this.getById(res.insertId)), temporaryPassword: temp };
  }

  async #activeOwners(merchantId, exceptId) {
    const [{ n }] = await this.pool.query(
      `SELECT COUNT(*) AS n FROM ${this.t.users} WHERE merchant_id = ? AND role = 'owner' AND status = 'active' AND id <> ?`,
      [merchantId, exceptId],
    );
    return Number(n);
  }

  async updateUser(id, changes, actor, ip = null) {
    const u = await this.getById(id);
    if (!u || u.is_superadmin) throw new AuthError(404, 'not_found', 'ไม่พบผู้ใช้');
    this.#assertScope(actor, u.merchant_id);
    if (u.id === actor.id) throw new AuthError(403, 'self_change', 'แก้สิทธิ์หรือสถานะของตัวเองไม่ได้');
    if (u.role === 'owner' && !actor.is_superadmin && actor.role !== 'owner') {
      throw new AuthError(403, 'cannot_assign', 'เฉพาะเจ้าของร้านแก้ไขเจ้าของร้านคนอื่นได้');
    }
    const sets = [];
    const params = [];
    if (changes.name !== undefined) {
      sets.push('name = ?');
      params.push(this.#cleanName(changes.name));
    }
    if (changes.role !== undefined) {
      const resolved = resolveRole(changes.role, changes.permissions);
      if (!canAssign(actor, resolved.role, resolved.permissions)) {
        throw new AuthError(403, 'cannot_assign', 'คุณให้สิทธิ์เกินกว่าที่ตัวเองมีไม่ได้');
      }
      if (u.role === 'owner' && resolved.role !== 'owner' && (await this.#activeOwners(u.merchant_id, u.id)) === 0) {
        throw new AuthError(409, 'last_owner', 'ต้องมีเจ้าของร้านอย่างน้อย 1 คน');
      }
      sets.push('role = ?', 'permissions = ?');
      params.push(resolved.role, resolved.permissions);
    }
    if (changes.status !== undefined) {
      if (!['active', 'disabled'].includes(changes.status)) throw bad('สถานะไม่ถูกต้อง');
      if (changes.status === 'disabled' && u.role === 'owner' && (await this.#activeOwners(u.merchant_id, u.id)) === 0) {
        throw new AuthError(409, 'last_owner', 'ต้องมีเจ้าของร้านอย่างน้อย 1 คน');
      }
      sets.push('status = ?');
      params.push(changes.status);
    }
    if (!sets.length) return this.publicUser(u);
    await this.pool.query(`UPDATE ${this.t.users} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    if (changes.status === 'disabled' || changes.role !== undefined) {
      await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ?`, [id]);
    }
    await this.audit?.record({ actor: userActor(actor), merchantId: u.merchant_id, action: 'user.update', target: u.email, ip, details: changes });
    return this.publicUser(await this.getById(id));
  }

  async resetPassword(id, actor, ip = null) {
    const u = await this.getById(id);
    if (!u || u.is_superadmin) throw new AuthError(404, 'not_found', 'ไม่พบผู้ใช้');
    this.#assertScope(actor, u.merchant_id);
    if (u.role === 'owner' && !actor.is_superadmin && actor.role !== 'owner') throw new AuthError(403, 'cannot_assign', 'ไม่มีสิทธิ์');
    const temp = temporaryPassword();
    await this.setPassword(id, temp, { mustChange: true });
    await this.audit?.record({ actor: userActor(actor), merchantId: u.merchant_id, action: 'user.reset_password', target: u.email, ip });
    return temp;
  }

  // ---------- sign in ----------

  #ipLimited(ip) {
    const now = Date.now();
    const list = (this.#ipAttempts.get(ip) ?? []).filter((t) => now - t < IP_WINDOW_MS);
    list.push(now);
    this.#ipAttempts.set(ip, list);
    if (this.#ipAttempts.size > 10_000) this.#ipAttempts.clear();
    return list.length > IP_MAX_ATTEMPTS;
  }

  async login({ email, password, ip = null, userAgent = null }) {
    if (this.#ipLimited(ip ?? 'unknown')) throw new AuthError(429, 'too_many_attempts', 'พยายามเข้าสู่ระบบบ่อยเกินไป ลองใหม่ภายหลัง');
    const invalid = new AuthError(401, 'invalid_credentials', 'อีเมลหรือรหัสผ่านไม่ถูกต้อง');
    const normalized = String(email ?? '').trim().toLowerCase();
    const u = EMAIL_RE.test(normalized) ? await this.#byEmail(normalized) : null;
    if (!u) {
      await dummyPasswordCheck();
      throw invalid;
    }
    if (u.locked_until && fromDbTime(u.locked_until, this.tz) > new Date()) {
      throw new AuthError(423, 'locked', `ใส่รหัสผิดหลายครั้ง บัญชีถูกล็อก ${LOCK_MINUTES} นาที`);
    }
    if (!(await verifyPassword(password ?? '', u.password_hash))) {
      const fails = u.failed_logins + 1;
      const lock = fails >= MAX_FAILED_LOGINS;
      await this.pool.query(
        `UPDATE ${this.t.users} SET failed_logins = ?, locked_until = ? WHERE id = ?`,
        [lock ? 0 : fails, lock ? this.#db(new Date(Date.now() + LOCK_MINUTES * 60_000)) : null, u.id],
      );
      await this.audit?.record({ actor: { type: 'user', id: u.id, label: u.email }, merchantId: u.merchant_id, action: lock ? 'login.locked' : 'login.failed', ip });
      throw invalid;
    }
    if (u.status !== 'active') throw new AuthError(403, 'account_disabled', 'บัญชีนี้ถูกปิดใช้งาน');
    if (u.merchant_id && !(await this.#merchantActive(u.merchant_id))) {
      throw new AuthError(403, 'merchant_suspended', 'ร้านค้านี้ถูกระงับการใช้งาน');
    }
    await this.pool.query(`UPDATE ${this.t.users} SET failed_logins = 0, locked_until = NULL, last_login_at = NOW(3) WHERE id = ?`, [u.id]);
    const token = randomToken(32);
    const csrf = randomToken(24);
    await this.pool.query(
      `INSERT INTO ${this.t.sessions} (id, user_id, csrf, mfa_ok, ip, user_agent, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [sha256hex(token), u.id, csrf, u.totp_enabled ? 0 : 1, ip, userAgent ? String(userAgent).slice(0, 300) : null,
        this.#db(new Date(Date.now() + this.s.sessionMaxHours * 3_600_000))],
    );
    await this.audit?.record({ actor: userActor(u), merchantId: u.merchant_id, action: 'login', ip });
    return { token, csrf, mfaRequired: Boolean(u.totp_enabled), user: this.publicUser(u) };
  }

  async #merchantActive(merchantId) {
    const [m] = await this.pool.query(`SELECT status FROM ${this.t.merchants} WHERE id = ?`, [merchantId]);
    return m?.status === 'active';
  }

  async verifyLoginTotp(token, code, ip = null) {
    const id = sha256hex(String(token ?? ''));
    const [s] = await this.pool.query(`SELECT * FROM ${this.t.sessions} WHERE id = ?`, [id]);
    if (!s) throw new AuthError(401, 'unauthorized', 'กรุณาเข้าสู่ระบบใหม่');
    if (s.mfa_ok) return;
    const u = await this.getById(s.user_id);
    const step = u?.totp_secret_enc
      ? verifyTotp(this.vault.decrypt(u.totp_secret_enc), code, { lastStep: u.totp_last_step })
      : null;
    if (step == null) {
      const fails = (this.#mfaFails.get(id) ?? 0) + 1;
      this.#mfaFails.set(id, fails);
      if (fails >= MFA_MAX_ATTEMPTS) {
        this.#mfaFails.delete(id);
        await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE id = ?`, [id]);
        await this.audit?.record({ actor: userActor(u), merchantId: u.merchant_id, action: 'login.mfa_failed', ip });
        throw new AuthError(401, 'unauthorized', 'ใส่รหัสผิดหลายครั้ง กรุณาเข้าสู่ระบบใหม่');
      }
      throw new AuthError(401, 'invalid_code', 'รหัส 2FA ไม่ถูกต้อง');
    }
    const used = await this.pool.query(
      `UPDATE ${this.t.users} SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)`,
      [step, u.id, step],
    );
    if (used.affectedRows !== 1) throw new AuthError(401, 'invalid_code', 'รหัสนี้ถูกใช้ไปแล้ว รอรหัสถัดไป');
    this.#mfaFails.delete(id);
    await this.pool.query(`UPDATE ${this.t.sessions} SET mfa_ok = 1 WHERE id = ?`, [id]);
  }

  /** Session from the cookie value; enforces idle + absolute expiry, user and merchant status. */
  async authenticate(token) {
    if (!token) return null;
    const id = sha256hex(String(token));
    const [s] = await this.pool.query(`SELECT * FROM ${this.t.sessions} WHERE id = ?`, [id]);
    if (!s) return null;
    const now = Date.now();
    const idleUntil = fromDbTime(s.last_seen_at, this.tz).getTime() + this.s.sessionIdleMin * 60_000;
    if (fromDbTime(s.expires_at, this.tz).getTime() <= now || idleUntil <= now) {
      await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE id = ?`, [id]);
      return null;
    }
    const u = await this.getById(s.user_id);
    if (!u || u.status !== 'active' || (u.merchant_id && !(await this.#merchantActive(u.merchant_id)))) {
      await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE id = ?`, [id]);
      return null;
    }
    if (now - fromDbTime(s.last_seen_at, this.tz).getTime() > 60_000) {
      await this.pool.query(`UPDATE ${this.t.sessions} SET last_seen_at = NOW(3) WHERE id = ?`, [id]);
    }
    return { session: s, user: u };
  }

  async logout(token) {
    if (token) await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE id = ?`, [sha256hex(String(token))]);
  }

  async changePassword(user, current, next, keepToken, ip = null) {
    if (!(await verifyPassword(current ?? '', user.password_hash))) throw new AuthError(400, 'wrong_password', 'รหัสผ่านปัจจุบันไม่ถูกต้อง');
    if (current === next) throw bad('รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสเดิม');
    const problem = passwordProblem(next);
    if (problem) throw bad(problem);
    await this.pool.query(`UPDATE ${this.t.users} SET password_hash = ?, must_change_password = 0 WHERE id = ?`,
      [await hashPassword(next), user.id]);
    await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ? AND id <> ?`, [user.id, sha256hex(String(keepToken ?? ''))]);
    await this.audit?.record({ actor: userActor(user), merchantId: user.merchant_id, action: 'user.change_password', ip });
  }

  // ---------- two-factor ----------

  async totpSetup(user) {
    if (user.totp_enabled) throw new AuthError(409, 'already_enabled', 'เปิด 2FA อยู่แล้ว');
    const secret = newTotpSecret();
    await this.pool.query(`UPDATE ${this.t.users} SET totp_secret_enc = ? WHERE id = ?`, [this.vault.encrypt(secret), user.id]);
    return { secret, uri: otpauthUri({ secret, account: user.email, issuer: this.issuer }) };
  }

  async totpEnable(user, code, ip = null) {
    const fresh = await this.getById(user.id);
    if (!fresh.totp_secret_enc) throw bad('เริ่มตั้งค่า 2FA ก่อน');
    const step = verifyTotp(this.vault.decrypt(fresh.totp_secret_enc), code);
    if (step == null) throw new AuthError(400, 'invalid_code', 'รหัสไม่ถูกต้อง ตรวจเวลาในมือถือแล้วลองใหม่');
    await this.pool.query(`UPDATE ${this.t.users} SET totp_enabled = 1, totp_last_step = ? WHERE id = ?`, [step, user.id]);
    await this.audit?.record({ actor: userActor(user), merchantId: user.merchant_id, action: 'user.2fa_enabled', ip });
  }

  async totpDisable(user, password, code, ip = null) {
    if (user.is_superadmin) throw new AuthError(403, 'required', 'superadmin ต้องเปิด 2FA ตลอดเวลา');
    if (!(await verifyPassword(password ?? '', user.password_hash))) throw new AuthError(400, 'wrong_password', 'รหัสผ่านไม่ถูกต้อง');
    if (verifyTotp(this.vault.decrypt(user.totp_secret_enc), code, { lastStep: user.totp_last_step }) == null) {
      throw new AuthError(400, 'invalid_code', 'รหัส 2FA ไม่ถูกต้อง');
    }
    await this.pool.query(`UPDATE ${this.t.users} SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = ?`, [user.id]);
    await this.audit?.record({ actor: userActor(user), merchantId: user.merchant_id, action: 'user.2fa_disabled', ip });
  }

  async cleanupSessions() {
    await this.pool.query(
      `DELETE FROM ${this.t.sessions} WHERE expires_at < NOW(3) OR last_seen_at < NOW(3) - INTERVAL ? MINUTE`,
      [this.s.sessionIdleMin],
    );
  }
}
