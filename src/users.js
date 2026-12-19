import {
  hashPassword, verifyPassword, dummyPasswordCheck, passwordProblem, temporaryPassword, randomToken, sha256hex,
  newTotpSecret, verifyTotp, otpauthUri,
} from './security.js';
import {
  resolveRole, canAssign, permissionsOf, resolvePlatformRole, isPlatformUser, isOwnerLike, seesShop, idList, isLimitedStaff,
  SHOP_ACCESS_PERMISSIONS,
} from './rbac.js';
import { userActor, diffChanges } from './audit.js';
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
/** A preset is its own set of rights: a permission list only goes with platform_custom, never silently dropped. */
const presetWithList = (role, permissions) => role !== 'platform_custom' && Array.isArray(permissions);
const PRESET_WITH_LIST = () => new AuthError(400, 'invalid_role', 'บทบาทสำเร็จรูปกำหนดสิทธิ์เองไม่ได้ ใช้บทบาท "กำหนดเอง"');
const bad = (msg) => new AuthError(400, 'invalid_request', msg);

/** Users, sessions, passwords and two-factor authentication for the console. */
export class UserService {
  #ipAttempts = new Map();
  #mfaFails = new Map();

  constructor({ pool, tables, vault, settings = {}, tzOffsetMinutes, logger, audit, issuer = 'ZEROGATEPAYKH' }) {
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
    kind: u.is_superadmin ? 'superadmin' : isPlatformUser(u) ? 'platform' : 'shop',
    merchant_id: u.merchant_id,
    role: u.is_superadmin ? 'superadmin' : u.role,
    permissions: [...permissionsOf(u)],
    custom_permissions: u.role === 'custom' || u.role === 'platform_custom' ? JSON.parse(u.permissions || '[]') : undefined,
    // platform staff: the shops and groups the superadmin chose (both null = every shop)
    merchant_ids: isPlatformUser(u) ? idList(u.merchant_ids) : undefined,
    group_ids: isPlatformUser(u) ? idList(u.group_ids) : undefined,
    limited: isPlatformUser(u) ? isLimitedStaff(u) : undefined,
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
    if (!e.isWellFormed() || !EMAIL_RE.test(e)) throw bad('อีเมลไม่ถูกต้อง');
    if (e.length > 190) throw bad('อีเมลยาวได้ไม่เกิน 190 ตัวอักษร'); // the column's size
    return e;
  }

  #cleanName(name) {
    const n = String(name ?? '').trim();
    if (!n || n.length > 150) throw bad('ชื่อต้องยาว 1-150 ตัวอักษร');
    return n;
  }

  /** A chosen list of shop or group ids as stored (JSON of sorted ids), or null = not chosen; only rows that exist. */
  async #cleanIds(list, table, missing) {
    if (list == null) return null;
    const ids = [...new Set((Array.isArray(list) ? list : [list]).map(Number))].sort((a, b) => a - b);
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw bad('รหัสร้านไม่ถูกต้อง');
    if (!ids.length) return '[]';
    const found = await this.pool.query(`SELECT id FROM ${table} WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
    if (found.length !== ids.length) throw bad(missing);
    return JSON.stringify(ids);
  }

  /**
   * What a staff member sees, as stored: both null = every shop; otherwise at least one shop or group (an empty
   * choice is refused: it would open nothing by mistake, and never every shop).
   */
  #checkScope(shops, groups) {
    if (shops == null && groups == null) return;
    if (!(JSON.parse(shops ?? '[]').length + JSON.parse(groups ?? '[]').length)) throw bad('เลือกอย่างน้อย 1 กลุ่มหรือ 1 ร้าน หรือให้เห็นทุกร้าน');
  }
  #shopIds = (list) => this.#cleanIds(list, this.t.merchants, 'ไม่พบร้านค้าบางร้านที่เลือก');
  #groupIds = (list) => this.#cleanIds(list, this.t.shopGroups, 'ไม่พบกลุ่มที่เลือก');

  /** The shops of a staff member's groups (their sessions carry them: user.group_shop_ids). */
  async #groupShops(groupIds) {
    if (!groupIds?.length) return [];
    const rows = await this.pool.query(`SELECT id FROM ${this.t.merchants} WHERE group_id IN (${groupIds.map(() => '?').join(', ')})`, groupIds);
    return rows.map((r) => Number(r.id));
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

  /**
   * Server-side recovery of the one superadmin (npm run superadmin -- --reset): a new temporary password,
   * optionally a new email and no 2FA, signed out everywhere; logged with the old and new values.
   */
  async recoverSuperadmin({ email = null, resetTotp = false, password }) {
    const su = await this.superadmin();
    if (!su) throw new AuthError(404, 'not_found', 'ยังไม่มี superadmin');
    const newEmail = email == null ? su.email : this.#cleanEmail(email);
    const problem = passwordProblem(password);
    if (problem) throw bad(problem);
    if (newEmail !== su.email) {
      try {
        await this.pool.query(`UPDATE ${this.t.users} SET email = ? WHERE id = ?`, [newEmail, su.id]);
      } catch (err) {
        if (err.errno === 1062) throw new AuthError(409, 'email_taken', 'อีเมลนี้มีผู้ใช้แล้ว');
        throw err;
      }
    }
    if (resetTotp) {
      await this.pool.query(`UPDATE ${this.t.users} SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = ?`, [su.id]);
    }
    await this.setPassword(su.id, password, { mustChange: true });
    const changes = {
      ...(newEmail !== su.email && { email: [su.email, newEmail] }),
      ...(resetTotp && su.totp_enabled && { totp_enabled: [true, false] }),
    };
    await this.audit?.record({
      action: resetTotp ? 'superadmin.reset_password_2fa' : 'superadmin.reset_password', target: newEmail,
      changes: Object.keys(changes).length ? changes : null,
    });
    return this.getById(su.id);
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

  /**
   * Shop users: their own shop's managers, platform staff of that shop (routes check their rights; staff limited to
   * some shops only those). Platform staff: superadmin only.
   */
  #assertScope(actor, merchantId) {
    if (actor.is_superadmin) return;
    if (!merchantId) throw new AuthError(404, 'not_found', 'ไม่พบข้อมูล');
    if (isPlatformUser(actor) ? !seesShop(actor, merchantId) : actor.merchant_id !== merchantId) {
      throw new AuthError(404, 'not_found', 'ไม่พบข้อมูล');
    }
  }

  /**
   * Editing, resetting or disabling someone takes their account over: allowed for owner-level actors, otherwise
   * only on users whose rights are all within the actor's own (never an owner).
   */
  #assertMayManage(actor, u) {
    if (isOwnerLike(actor)) return;
    const mine = permissionsOf(actor);
    if (u.role === 'owner' || [...permissionsOf(u)].some((p) => !mine.has(p))) {
      throw new AuthError(403, 'cannot_assign', 'จัดการผู้ใช้ที่มีสิทธิ์มากกว่าคุณไม่ได้');
    }
  }

  /**
   * The platform's people (any status) whose scope takes in this shop: why (every shop / this shop / its group) and
   * what their rights open there (its pages, changes in it, the all-shops pages that count it, the logs). The
   * superadmin first, then by name.
   */
  async whoSeesShop(merchant) {
    const rows = await this.pool.query(`SELECT * FROM ${this.t.users} WHERE merchant_id IS NULL ORDER BY is_superadmin DESC, name, id`);
    const out = [];
    for (const u of rows) {
      if (!u.is_superadmin && !isPlatformUser(u)) continue;
      let via = 'all';
      if (isLimitedStaff(u)) {
        if ((idList(u.merchant_ids) ?? []).includes(Number(merchant.id))) via = 'shop';
        else if (merchant.group_id != null && (idList(u.group_ids) ?? []).includes(Number(merchant.group_id))) via = 'group';
        else continue;
      }
      const p = permissionsOf(u);
      out.push({
        id: u.id, name: u.name, email: u.email, role: u.is_superadmin ? 'superadmin' : u.role, status: u.status, superadmin: Boolean(u.is_superadmin),
        via, group_id: via === 'group' ? Number(merchant.group_id) : null,
        opens_shop: SHOP_ACCESS_PERMISSIONS.some((k) => p.has(k)), edits_shop: p.has('platform.shops.edit'),
        reports: p.has('platform.reports.view') || p.has('platform.overview.view'), logs: p.has('platform.logs.view'),
      });
    }
    return out;
  }

  /** Everyone who works for the platform (superadmin + staff, any status): shown anonymised to shops. */
  async platformUserIds() {
    return (await this.pool.query(`SELECT id FROM ${this.t.users} WHERE merchant_id IS NULL`)).map((r) => Number(r.id));
  }

  /**
   * merchant_ids / group_ids: the only shops and the shop groups the staff member may see (both null or left out:
   * every shop, also those added later).
   */
  async createPlatformUser({ email, name, role, permissions, merchant_ids: merchantIds = null, group_ids: groupIds = null }, actor) {
    if (!actor?.is_superadmin) throw new AuthError(403, 'forbidden', 'เฉพาะ superadmin');
    if (presetWithList(role, permissions)) throw PRESET_WITH_LIST();
    const resolved = resolvePlatformRole(role, permissions);
    const shops = await this.#shopIds(merchantIds);
    const groups = await this.#groupIds(groupIds);
    this.#checkScope(shops, groups);
    const temp = temporaryPassword();
    const cleanEmail = this.#cleanEmail(email);
    let res;
    try {
      res = await this.pool.query(
        `INSERT INTO ${this.t.users} (email, name, password_hash, merchant_id, role, permissions, merchant_ids, group_ids, must_change_password)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 1)`,
        [cleanEmail, this.#cleanName(name), await hashPassword(temp), resolved.role, resolved.permissions, shops, groups],
      );
    } catch (err) {
      if (err.errno === 1062) throw new AuthError(409, 'email_taken', 'อีเมลนี้มีผู้ใช้แล้ว');
      throw err;
    }
    await this.audit?.record({
      actor: userActor(actor), merchantId: null, action: 'user.create', target: cleanEmail,
      details: {
        role: resolved.role, kind: 'platform', ...(resolved.permissions && { permissions: JSON.parse(resolved.permissions) }),
        ...(shops && { merchant_ids: JSON.parse(shops) }),
        ...(groups && { group_ids: JSON.parse(groups) }),
      },
    });
    return { user: this.publicUser(await this.getById(res.insertId)), temporaryPassword: temp };
  }

  async updatePlatformUser(id, changes, actor) {
    if (!actor?.is_superadmin) throw new AuthError(403, 'forbidden', 'เฉพาะ superadmin');
    const u = await this.getById(id);
    if (!u || !isPlatformUser(u)) throw new AuthError(404, 'not_found', 'ไม่พบผู้ใช้');
    const sets = [];
    const params = [];
    if (changes.name !== undefined) {
      sets.push('name = ?');
      params.push(this.#cleanName(changes.name));
    }
    if (changes.email !== undefined) {
      sets.push('email = ?');
      params.push(this.#cleanEmail(changes.email));
    }
    if (changes.role !== undefined || changes.permissions !== undefined) {
      if (presetWithList(changes.role ?? u.role, changes.permissions)) throw PRESET_WITH_LIST();
      const resolved = resolvePlatformRole(changes.role ?? u.role, changes.permissions ?? JSON.parse(u.permissions || '[]'));
      sets.push('role = ?', 'permissions = ?');
      params.push(resolved.role, resolved.permissions);
    }
    if (changes.status !== undefined) {
      if (!['active', 'disabled'].includes(changes.status)) throw bad('สถานะไม่ถูกต้อง');
      sets.push('status = ?');
      params.push(changes.status);
    }
    if (changes.merchant_ids !== undefined || changes.group_ids !== undefined) {
      // a list left out stays as stored
      const shops = changes.merchant_ids === undefined ? u.merchant_ids : await this.#shopIds(changes.merchant_ids);
      const groups = changes.group_ids === undefined ? u.group_ids : await this.#groupIds(changes.group_ids);
      this.#checkScope(shops, groups);
      sets.push('merchant_ids = ?', 'group_ids = ?');
      params.push(shops, groups);
    }
    if (!sets.length) return this.publicUser(u);
    try {
      await this.pool.query(`UPDATE ${this.t.users} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    } catch (err) {
      if (err.errno === 1062) throw new AuthError(409, 'email_taken', 'อีเมลนี้มีผู้ใช้แล้ว');
      throw err;
    }
    const fresh = await this.getById(id);
    // the shop list as ids in the log (null = every shop), like the other values
    // the shop list and groups as ids in the log (null = not chosen), like the other values
    const shopsOf = (x) => ({ ...x, merchant_ids: idList(x.merchant_ids), group_ids: idList(x.group_ids) });
    const diff = diffChanges(shopsOf(u), shopsOf(fresh), ['name', 'email', 'role', 'permissions', 'status', 'merchant_ids', 'group_ids']);
    if (diff?.email || diff?.role || diff?.permissions || diff?.status || diff?.merchant_ids || diff?.group_ids) {
      await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ?`, [id]); // rights changed: sign in again
    }
    if (diff) await this.audit?.record({ actor: userActor(actor), merchantId: null, action: 'user.update', target: u.email, changes: diff });
    return this.publicUser(fresh);
  }

  async listUsers(merchantId) {
    const rows = merchantId == null
      ? await this.pool.query(`SELECT * FROM ${this.t.users} ORDER BY is_superadmin DESC, merchant_id, id`)
      : await this.pool.query(`SELECT * FROM ${this.t.users} WHERE merchant_id = ? ORDER BY id`, [merchantId]);
    return rows.map(this.publicUser);
  }

  /** trusted: the caller already checked the actor's right to add this user (a shop's owner, by merchants.edit). */
  async createUser({ merchantId, email, name, role, permissions }, actor, ip = null, { trusted = false } = {}) {
    this.#assertScope(actor, merchantId);
    if (!merchantId) throw bad('ต้องระบุร้านค้า');
    const resolved = resolveRole(role, permissions);
    const requested = resolved.permissions ?? null;
    if (!trusted && !canAssign(actor, resolved.role, requested)) {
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
    this.#assertMayManage(actor, u);
    const sets = [];
    const params = [];
    if (changes.name !== undefined) {
      sets.push('name = ?');
      params.push(this.#cleanName(changes.name));
    }
    const newEmail = changes.email === undefined ? u.email : this.#cleanEmail(changes.email);
    if (newEmail !== u.email) {
      sets.push('email = ?');
      params.push(newEmail);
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
    try {
      await this.pool.query(`UPDATE ${this.t.users} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    } catch (err) {
      if (err.errno === 1062) throw new AuthError(409, 'email_taken', 'อีเมลนี้มีผู้ใช้แล้ว');
      throw err;
    }
    const fresh = await this.getById(id);
    const diff = diffChanges(u, fresh, ['name', 'email', 'role', 'permissions', 'status']);
    if (diff?.email || diff?.role || diff?.permissions || changes.status === 'disabled') {
      await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ?`, [id]); // identity or rights changed
    }
    if (diff) await this.audit?.record({ actor: userActor(actor), merchantId: u.merchant_id, action: 'user.update', target: u.email, ip, changes: diff });
    return this.publicUser(fresh);
  }

  async resetPassword(id, actor, ip = null) {
    const u = await this.getById(id);
    if (!u || u.is_superadmin) throw new AuthError(404, 'not_found', 'ไม่พบผู้ใช้');
    this.#assertScope(actor, u.merchant_id);
    this.#assertMayManage(actor, u);
    const temp = temporaryPassword();
    await this.setPassword(id, temp, { mustChange: true });
    await this.audit?.record({ actor: userActor(actor), merchantId: u.merchant_id, action: 'user.reset_password', target: u.email, ip });
    return temp;
  }

  /** Lost phone: removes the user's 2FA and signs them out everywhere (same rules as a password reset). */
  async resetTotp(id, actor, { reason = null } = {}) {
    const u = await this.getById(id);
    if (!u || u.is_superadmin) throw new AuthError(404, 'not_found', 'ไม่พบผู้ใช้');
    this.#assertScope(actor, u.merchant_id);
    if (u.id === actor.id) throw new AuthError(403, 'self_change', 'รีเซ็ต 2FA ของตัวเองไม่ได้ ใช้หน้าบัญชีของฉัน');
    this.#assertMayManage(actor, u);
    await this.pool.query(
      `UPDATE ${this.t.users} SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = ?`, [id]);
    await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ?`, [id]);
    await this.audit?.record({
      actor: userActor(actor), merchantId: u.merchant_id, action: 'user.reset_2fa', target: u.email, reason,
      changes: u.totp_enabled ? { totp_enabled: [true, false] } : null,
    });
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
    // staff given shop groups: the groups' shops as they are now (a shop put into a group is seen at once)
    if (isPlatformUser(u) && u.group_ids != null) u.group_shop_ids = await this.#groupShops(idList(u.group_ids));
    return { session: s, user: u };
  }

  /**
   * A deleted group leaves every staff member who had it; their sessions end (what they see changed). left_empty: no
   * shop and no group remain, so they see no shop at all (never every shop).
   */
  async dropGroup(groupId, actor, ip = null) {
    const rows = await this.pool.query(`SELECT * FROM ${this.t.users} WHERE merchant_id IS NULL AND group_ids IS NOT NULL`);
    const out = [];
    for (const u of rows) {
      const before = idList(u.group_ids);
      if (!before.includes(groupId)) continue;
      const after = before.filter((id) => id !== groupId);
      await this.pool.query(`UPDATE ${this.t.users} SET group_ids = ? WHERE id = ?`, [JSON.stringify(after), u.id]);
      await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ?`, [u.id]);
      await this.audit?.record({ actor: userActor(actor), merchantId: null, action: 'user.update', target: u.email, ip, changes: { group_ids: [before, after] } });
      out.push({ id: u.id, email: u.email, name: u.name, left_empty: !after.length && !(idList(u.merchant_ids) ?? []).length });
    }
    return out;
  }

  async logout(token) {
    if (!token) return;
    const id = sha256hex(String(token));
    const [s] = await this.pool.query(`SELECT user_id FROM ${this.t.sessions} WHERE id = ?`, [id]);
    if (!s) return;
    await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE id = ?`, [id]);
    const u = await this.getById(s.user_id);
    if (u) await this.audit?.record({ actor: userActor(u), merchantId: u.merchant_id, action: 'logout' });
  }

  async updateProfile(user, { name }) {
    const clean = this.#cleanName(name);
    if (clean !== user.name) {
      await this.pool.query(`UPDATE ${this.t.users} SET name = ? WHERE id = ?`, [clean, user.id]);
      await this.audit?.record({
        actor: userActor(user), merchantId: user.merchant_id, action: 'user.profile_update', target: user.email,
        changes: { name: [user.name, clean] },
      });
    }
    return this.publicUser(await this.getById(user.id));
  }

  /** Own sign-in email: needs the current password and, when 2FA is on, a fresh code. Other sessions end. */
  async changeEmail(user, { email, password, code }, keepToken) {
    const next = this.#cleanEmail(email);
    if (!(await verifyPassword(password ?? '', user.password_hash))) throw new AuthError(400, 'wrong_password', 'รหัสผ่านไม่ถูกต้อง');
    if (next === user.email) throw new AuthError(400, 'same_email', 'เป็นอีเมลที่ใช้อยู่แล้ว');
    if (user.totp_enabled) {
      const fresh = await this.getById(user.id);
      const step = verifyTotp(this.vault.decrypt(fresh.totp_secret_enc), code, { lastStep: fresh.totp_last_step });
      if (step == null) throw new AuthError(400, 'invalid_code', 'รหัส 2FA ไม่ถูกต้อง');
      const used = await this.pool.query(
        `UPDATE ${this.t.users} SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)`,
        [step, user.id, step],
      );
      if (used.affectedRows !== 1) throw new AuthError(400, 'invalid_code', 'รหัสนี้ถูกใช้ไปแล้ว รอรหัสถัดไป');
    }
    try {
      await this.pool.query(`UPDATE ${this.t.users} SET email = ? WHERE id = ?`, [next, user.id]);
    } catch (err) {
      if (err.errno === 1062) throw new AuthError(409, 'email_taken', 'อีเมลนี้มีผู้ใช้แล้ว');
      throw err;
    }
    await this.pool.query(`DELETE FROM ${this.t.sessions} WHERE user_id = ? AND id <> ?`, [user.id, sha256hex(String(keepToken ?? ''))]);
    await this.audit?.record({
      actor: userActor({ ...user, email: next }), merchantId: user.merchant_id, action: 'user.email_change', target: next,
      changes: { email: [user.email, next] },
    });
    return this.publicUser(await this.getById(user.id));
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
    await this.audit?.record({
      actor: userActor(user), merchantId: user.merchant_id, action: 'user.2fa_enabled', ip, changes: { totp_enabled: [false, true] },
    });
  }

  async totpDisable(user, password, code, ip = null) {
    if (user.is_superadmin || isPlatformUser(user)) throw new AuthError(403, 'required', 'ผู้ดูแลแพลตฟอร์มต้องเปิด 2FA ตลอดเวลา');
    if (!(await verifyPassword(password ?? '', user.password_hash))) throw new AuthError(400, 'wrong_password', 'รหัสผ่านไม่ถูกต้อง');
    if (verifyTotp(this.vault.decrypt(user.totp_secret_enc), code, { lastStep: user.totp_last_step }) == null) {
      throw new AuthError(400, 'invalid_code', 'รหัส 2FA ไม่ถูกต้อง');
    }
    await this.pool.query(`UPDATE ${this.t.users} SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = ?`, [user.id]);
    await this.audit?.record({
      actor: userActor(user), merchantId: user.merchant_id, action: 'user.2fa_disabled', ip, changes: { totp_enabled: [true, false] },
    });
  }

  async cleanupSessions() {
    await this.pool.query(
      `DELETE FROM ${this.t.sessions} WHERE expires_at < NOW(3) OR last_seen_at < NOW(3) - INTERVAL ? MINUTE`,
      [this.s.sessionIdleMin],
    );
  }
}
