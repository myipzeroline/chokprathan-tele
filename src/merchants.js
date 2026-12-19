import crypto from 'node:crypto';
import { validateTemplate, decodeKhqr, accountNumbersOf } from './khqr.js';
import { bankOfKhqr } from './banks.js';
import { randomToken, sha256hex } from './security.js';
import { userActor, diffChanges } from './audit.js';
import { dbTimeToIso, toDbTime } from './time.js';
import { feeOf, FEE_RATE_MAX } from './fees.js';

export class MerchantError extends Error {
  constructor(statusCode, code, message, data) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.data = data;
  }
}

/** Shop codes: 'M' + 7 characters without look-alikes (0/O, 1/I/L, U): random, so they reveal nothing. */
export const MERCHANT_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function newMerchantCode(randomInt = crypto.randomInt) {
  let code = 'M';
  for (let i = 0; i < 7; i++) code += MERCHANT_CODE_ALPHABET[randomInt(MERCHANT_CODE_ALPHABET.length)];
  return code;
}

const PAIRING_TTL_MIN = 30;
const bad = (msg) => new MerchantError(400, 'invalid_request', msg);
const notFound = () => new MerchantError(404, 'not_found', 'ไม่พบข้อมูล');
/** Where the money goes: the merchant-account field of a KHQR (tag 30, or 29 for individuals) with all sub-tags. */
const destinationOf = (khqr) => decodeKhqr(khqr).fields.filter((f) => f.tag === '29' || f.tag === '30').map((f) => `${f.tag}:${f.value}`).join('|');
const cityOf = (khqr) => decodeKhqr(khqr).merchantCity ?? null;

export const normalizePairingCode = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** A fee rate in % as the database keeps it ('0.800'): 0 up to FEE_RATE_MAX, at most 3 decimals ("0.8", "1.25", "0.875"). */
export function feeRate(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{1,2})(?:\.(\d{1,3}))?$/.exec(text);
  if (!m || Number(text) > FEE_RATE_MAX) throw bad('อัตราค่าธรรมเนียมต้องเป็น 0 ถึง 20% (ทศนิยมไม่เกิน 3 ตำแหน่ง)');
  return `${Number(m[1])}.${(m[2] ?? '').padEnd(3, '0')}`;
}

function pairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Merchants, their ABA accounts, webhook settings, and the Telegram group <-> account mapping. */
export class MerchantService {
  #chatCache = new Map();
  #cacheAt = 0;

  constructor({ pool, tables, vault, tzOffsetMinutes, logger, audit, users, newCode = newMerchantCode }) {
    this.newCode = newCode;
    this.pool = pool;
    this.t = tables;
    this.vault = vault;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'merchants' });
    this.audit = audit;
    this.users = users;
  }

  // ---------- merchants ----------

  publicMerchant = (m) => ({
    id: m.id,
    code: m.code,
    name: m.name,
    status: m.status,
    // the platform's views only (list(), get(id, { withGroup })): a shop's own people never see its group
    group_id: m.group_name === undefined ? undefined : m.group_id ?? null,
    group_name: m.group_name === undefined ? undefined : m.group_name ?? null,
    webhook_url: m.webhook_url,
    webhook_secret_set: Boolean(m.webhook_secret_enc),
    created_at: dbTimeToIso(m.created_at, this.tz),
    accounts: m.accounts === undefined ? undefined : Number(m.accounts),
    users: m.users === undefined ? undefined : Number(m.users),
  });

  async list() {
    const rows = await this.pool.query(
      `SELECT m.*, g.name AS group_name, (SELECT COUNT(*) FROM ${this.t.accounts} a WHERE a.merchant_id = m.id) AS accounts,
              (SELECT COUNT(*) FROM ${this.t.users} u WHERE u.merchant_id = m.id) AS users
         FROM ${this.t.merchants} m LEFT JOIN ${this.t.shopGroups} g ON g.id = m.group_id ORDER BY m.id`,
    );
    return rows.map(this.publicMerchant);
  }

  async getRow(id) {
    const [m] = await this.pool.query(`SELECT * FROM ${this.t.merchants} WHERE id = ?`, [id]);
    return m ?? null;
  }

  async get(id, { withGroup = false } = {}) {
    const [m] = withGroup
      ? await this.pool.query(`SELECT m.*, g.name AS group_name FROM ${this.t.merchants} m LEFT JOIN ${this.t.shopGroups} g ON g.id = m.group_id WHERE m.id = ?`, [id])
      : [await this.getRow(id)];
    if (!m) throw notFound();
    return this.publicMerchant(m);
  }

  /** groupId: the shop's group (the superadmin's choice; the route checks who asks). */
  async create({ name, owner, groupId = null }, actor, ip = null) {
    const cleanName = String(name ?? '').trim();
    if (!cleanName || cleanName.length > 150) throw bad('ชื่อร้านต้องยาว 1-150 ตัวอักษร');
    if (!owner?.email || !owner?.name) throw bad('ต้องระบุอีเมลและชื่อเจ้าของร้าน');
    if (groupId != null) await this.#chosenGroup(groupId);
    let res;
    let cleanCode;
    for (let attempt = 1; !res; attempt++) {
      cleanCode = this.newCode();
      try {
        res = await this.pool.query(`INSERT INTO ${this.t.merchants} (code, name, group_id) VALUES (?, ?, ?)`, [cleanCode, cleanName, groupId]);
      } catch (err) {
        if (err.errno !== 1062 || attempt >= 5) throw err; // a taken code: draw another
      }
    }
    const merchantId = Number(res.insertId);
    let ownerResult;
    try {
      ownerResult = await this.users.createUser({ merchantId, email: owner.email, name: owner.name, role: 'owner' }, actor, ip, { trusted: true });
    } catch (err) {
      await this.pool.query(`DELETE FROM ${this.t.merchants} WHERE id = ?`, [merchantId]);
      throw err;
    }
    await this.audit?.record({
      actor: userActor(actor), merchantId, action: 'merchant.create', target: cleanCode, ip, ...(groupId != null && { details: { group_id: groupId } }),
    });
    return { merchant: await this.get(merchantId), owner: ownerResult };
  }

  // ---------- shop groups (the superadmin's; a shop is in one group at most) ----------

  #cleanGroupName(name) {
    const n = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!n || n.length > 100) throw bad('ชื่อกลุ่มต้องยาว 1-100 ตัวอักษร');
    return n;
  }

  async #groupRow(id) {
    const [g] = await this.pool.query(`SELECT * FROM ${this.t.shopGroups} WHERE id = ?`, [id]);
    return g ?? null;
  }

  /** A group named in a request (a shop's group, a staff member's groups): it must exist. */
  async #chosenGroup(id) {
    const g = await this.#groupRow(id);
    if (!g) throw bad('ไม่พบกลุ่มที่เลือก');
    return g;
  }

  /** Every group by name, with how many shops it holds. */
  async listGroups() {
    const rows = await this.pool.query(
      `SELECT g.id, g.name, g.created_at, (SELECT COUNT(*) FROM ${this.t.merchants} m WHERE m.group_id = g.id) AS shops
         FROM ${this.t.shopGroups} g ORDER BY g.name, g.id`,
    );
    return rows.map((g) => ({ id: g.id, name: g.name, shops: Number(g.shops), created_at: dbTimeToIso(g.created_at, this.tz) }));
  }

  async #saveGroupName(sql, params) {
    try {
      return await this.pool.query(sql, params);
    } catch (err) {
      if (err.errno === 1062) throw new MerchantError(409, 'group_exists', 'มีกลุ่มชื่อนี้แล้ว');
      throw err;
    }
  }

  async createGroup(name, actor, ip = null) {
    const clean = this.#cleanGroupName(name);
    const res = await this.#saveGroupName(`INSERT INTO ${this.t.shopGroups} (name) VALUES (?)`, [clean]);
    await this.audit?.record({ actor: userActor(actor), merchantId: null, action: 'group.create', target: clean, ip });
    return (await this.listGroups()).find((g) => g.id === Number(res.insertId));
  }

  async renameGroup(id, name, actor, ip = null) {
    const g = await this.#groupRow(id);
    if (!g) throw notFound();
    const clean = this.#cleanGroupName(name);
    if (clean !== g.name) {
      await this.#saveGroupName(`UPDATE ${this.t.shopGroups} SET name = ? WHERE id = ?`, [clean, id]);
      await this.audit?.record({ actor: userActor(actor), merchantId: null, action: 'group.rename', target: clean, ip, changes: { name: [g.name, clean] } });
    }
    return (await this.listGroups()).find((x) => x.id === Number(id));
  }

  /**
   * The group goes; its shops keep everything but the group, staff lose it from their groups (UserService.dropGroup,
   * which ends their sessions). Returns how many shops left it and the staff it was taken from.
   */
  async deleteGroup(id, actor, ip = null) {
    const g = await this.#groupRow(id);
    if (!g) throw notFound();
    const res = await this.pool.query(`UPDATE ${this.t.merchants} SET group_id = NULL WHERE group_id = ?`, [id]);
    await this.pool.query(`DELETE FROM ${this.t.shopGroups} WHERE id = ?`, [id]);
    const staff = await this.users.dropGroup(Number(id), actor, ip);
    await this.audit?.record({
      actor: userActor(actor), merchantId: null, action: 'group.delete', target: g.name, ip,
      details: { shops: res.affectedRows, staff: staff.map((s) => s.email) },
    });
    return { shops: res.affectedRows, staff };
  }

  /** A shop's group (null: none); logged in the shop. */
  async setGroup(merchantId, groupId, actor, ip = null) {
    const m = await this.getRow(merchantId);
    if (!m) throw notFound();
    if (groupId != null) await this.#chosenGroup(groupId);
    const next = groupId ?? null;
    if ((m.group_id ?? null) !== next) {
      await this.pool.query(`UPDATE ${this.t.merchants} SET group_id = ? WHERE id = ?`, [next, merchantId]);
      await this.audit?.record({
        actor: userActor(actor), merchantId, action: 'merchant.update', target: m.code, ip, changes: { group_id: [m.group_id ?? null, next] },
      });
    }
    return this.get(merchantId);
  }

  /**
   * The first owner of a shop that has nobody yet (whoever may add shops may add their owners). A shop with
   * people gets more owners from its team page: an owner whose temporary password the staff member sees would
   * be their way into that shop.
   */
  async addOwner(id, { email, name }, actor, ip = null) {
    if (!(await this.getRow(id))) throw notFound();
    const [{ n }] = await this.pool.query(`SELECT COUNT(*) AS n FROM ${this.t.users} WHERE merchant_id = ?`, [id]);
    if (Number(n) > 0) throw new MerchantError(409, 'has_users', 'ร้านนี้มีผู้ใช้แล้ว เพิ่มเจ้าของร้านได้จากหน้าพนักงานของร้าน');
    return this.users.createUser({ merchantId: id, email, name, role: 'owner' }, actor, ip, { trusted: true });
  }

  async update(id, { name, status }, actor, ip = null) {
    const m = await this.getRow(id);
    if (!m) throw notFound();
    const before = { name: m.name, status: m.status };
    const sets = [];
    const params = [];
    if (name !== undefined) {
      const n = String(name).trim();
      if (!n || n.length > 150) throw bad('ชื่อร้านต้องยาว 1-150 ตัวอักษร');
      sets.push('name = ?');
      params.push(n);
    }
    if (status !== undefined) {
      if (!['active', 'suspended'].includes(status)) throw bad('สถานะไม่ถูกต้อง');
      sets.push('status = ?');
      params.push(status);
    }
    if (sets.length) await this.pool.query(`UPDATE ${this.t.merchants} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    this.invalidate();
    const after = await this.get(id);
    const changes = diffChanges(before, after, ['name', 'status']);
    if (changes) await this.audit?.record({ actor: userActor(actor), merchantId: id, action: 'merchant.update', target: after.code, ip, changes });
    return after;
  }

  // ---------- platform fees (superadmin only) ----------

  /** The platform default fee rate in % ('0.800'): every shop without its own rate pays it. */
  async feeDefault() {
    const [row] = await this.pool.query(`SELECT value FROM ${this.t.settings} WHERE name = 'fee_rate'`);
    return row ? feeRate(row.value) : '0.000';
  }

  /** Every shop's own fee rate ({ merchant_id, fee_rate }; null = it pays the platform default). */
  async feeRates() {
    const rows = await this.pool.query(`SELECT id, fee_rate FROM ${this.t.merchants} ORDER BY id`);
    return rows.map((m) => ({ merchant_id: m.id, fee_rate: m.fee_rate ?? null }));
  }

  /**
   * Superadmin only: the platform default fee rate in % (0 = shops without their own rate pay nothing). Payments keep
   * the fee they got when they reached their shop, so a change applies to later payments only.
   */
  async setFeeDefault(rate, actor, ip = null) {
    if (!actor?.is_superadmin) throw new MerchantError(403, 'forbidden', 'เฉพาะ superadmin');
    const next = feeRate(rate);
    const before = await this.feeDefault();
    await this.pool.query(
      `INSERT INTO ${this.t.settings} (name, value) VALUES ('fee_rate', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)`, [next]);
    // fee.* rows are shown to the superadmin only (console-logs.js)
    const changes = diffChanges({ fee_rate: before }, { fee_rate: next }, ['fee_rate']);
    if (changes) await this.audit?.record({ actor: userActor(actor), action: 'fee.default_set', ip, changes });
    return { fee_rate: next };
  }

  /**
   * Superadmin only: a shop's own fee rate in % (null: back to the platform default). Later payments only, as above.
   */
  async setFeeRate(id, rate, actor, ip = null) {
    if (!actor?.is_superadmin) throw new MerchantError(403, 'forbidden', 'เฉพาะ superadmin');
    const m = await this.getRow(id);
    if (!m) throw notFound();
    const next = rate === null ? null : feeRate(rate); // an empty field is refused, not taken as "the default"
    await this.pool.query(`UPDATE ${this.t.merchants} SET fee_rate = ? WHERE id = ?`, [next, id]);
    const changes = diffChanges({ fee_rate: m.fee_rate ?? null }, { fee_rate: next }, ['fee_rate']);
    if (changes) await this.audit?.record({ actor: userActor(actor), merchantId: id, action: 'fee.set', target: m.code, ip, changes });
    return { merchant_id: id, fee_rate: next };
  }

  // ---------- webhook ----------

  async setWebhook(merchantId, url, actor, ip = null) {
    let clean = null;
    if (url) {
      try {
        const u = new URL(String(url));
        const local = ['localhost', '127.0.0.1'].includes(u.hostname);
        if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new Error('scheme');
        clean = u.toString();
      } catch {
        throw bad('webhook URL ต้องเป็น https://');
      }
    }
    const before = (await this.getRow(merchantId))?.webhook_url ?? null;
    await this.pool.query(`UPDATE ${this.t.merchants} SET webhook_url = ? WHERE id = ?`, [clean, merchantId]);
    await this.audit?.record({
      actor: userActor(actor), merchantId, action: 'webhook.update', target: clean, ip,
      changes: diffChanges({ webhook_url: before }, { webhook_url: clean }, ['webhook_url']),
    });
    return this.get(merchantId);
  }

  async rotateWebhookSecret(merchantId, actor, ip = null) {
    const secret = `whsec_${randomToken(24)}`;
    await this.pool.query(`UPDATE ${this.t.merchants} SET webhook_secret_enc = ? WHERE id = ?`, [this.vault.encrypt(secret), merchantId]);
    await this.audit?.record({ actor: userActor(actor), merchantId, action: 'webhook.rotate_secret', ip });
    return secret;
  }

  async webhookConfig(merchantId) {
    const m = await this.getRow(merchantId);
    if (!m?.webhook_url || !m.webhook_secret_enc) return null;
    return { url: m.webhook_url, secret: this.vault.decrypt(m.webhook_secret_enc) };
  }

  // ---------- ABA accounts ----------

  publicAccount = (a) => ({
    id: a.id,
    merchant_id: a.merchant_id,
    bank: a.bank,
    label: a.label,
    khqr_identity: a.khqr_identity,
    khqr_name: a.khqr_name,
    status: a.status,
    telegram: {
      linked: a.tg_chat_id != null,
      chat_id: a.tg_chat_id != null ? String(a.tg_chat_id) : null,
      title: a.tg_chat_title,
      invite_link: a.tg_invite_link,
      alerts: Boolean(a.tg_alerts),
      pairing_pending: Boolean(a.pairing_code_hash),
    },
    aba_connected_at: dbTimeToIso(a.aba_connected_at, this.tz),
    last_notification_at: dbTimeToIso(a.last_notification_at, this.tz),
    created_at: dbTimeToIso(a.created_at, this.tz),
  });

  async listAccounts(merchantId) {
    const rows = await this.pool.query(`SELECT * FROM ${this.t.accounts} WHERE merchant_id = ? ORDER BY id`, [merchantId]);
    return rows.map(this.publicAccount);
  }

  async accountRow(id, merchantId) {
    const [a] = await this.pool.query(`SELECT * FROM ${this.t.accounts} WHERE id = ? AND merchant_id = ?`, [id, merchantId]);
    if (!a) throw notFound();
    return a;
  }

  async createAccount(merchantId, { label, khqr }, actor, ip = null) {
    const cleanLabel = String(label ?? '').trim();
    if (!cleanLabel || cleanLabel.length > 100) throw bad('ชื่อบัญชีต้องยาว 1-100 ตัวอักษร');
    let info;
    try {
      info = validateTemplate(String(khqr ?? '').trim());
    } catch (err) {
      throw bad(`QR ใช้ไม่ได้: ${err.message}`);
    }
    // the bank comes from the Bakong account in the QR; a bank whose Telegram alerts cannot be read is refused
    const bank = bankOfKhqr(info);
    if (!bank) throw bad('ธนาคารนี้ยังไม่รองรับ (รองรับ ABA และ Woori)');
    const identity = info.merchantId ?? info.accountId;
    let res;
    try {
      res = await this.pool.query(
        `INSERT INTO ${this.t.accounts} (merchant_id, bank, label, khqr_template, khqr_identity, khqr_name) VALUES (?, ?, ?, ?, ?, ?)`,
        [merchantId, bank, cleanLabel, String(khqr).trim(), identity, info.merchantName],
      );
    } catch (err) {
      if (err.errno === 1062) throw new MerchantError(409, 'account_exists', 'บัญชีนี้ถูกเพิ่มในระบบแล้ว (บัญชีหนึ่งใช้ได้กับร้านเดียว)');
      throw err;
    }
    await this.audit?.record({ actor: userActor(actor), merchantId, action: 'account.create', target: identity, ip });
    return this.publicAccount(await this.accountRow(res.insertId, merchantId));
  }

  async updateAccount(id, merchantId, { label, status, tg_alerts: tgAlerts, khqr }, actor, ip = null) {
    const a = await this.accountRow(id, merchantId);
    let qr = null;
    if (khqr !== undefined) {
      let info;
      try {
        info = validateTemplate(String(khqr ?? '').trim());
      } catch (err) {
        throw bad(`QR ใช้ไม่ได้: ${err.message}`);
      }
      const identity = info.merchantId ?? info.accountId;
      // same account = the same destination (Bakong account, merchant id / account number, bank); only name/city may
      // differ, so the account's bank never changes either
      // (Woori also names the customer's USD account in tag 62.07, which payments and alerts rely on: it must stay too)
      const sameNumbers = a.bank !== 'WOORI' || accountNumbersOf(khqr).join('|') === accountNumbersOf(a.khqr_template).join('|');
      if (identity !== a.khqr_identity || destinationOf(khqr) !== destinationOf(a.khqr_template) || !sameNumbers) {
        throw new MerchantError(409, 'different_account', 'QR นี้เป็นบัญชีอื่น ให้เพิ่มเป็นบัญชีใหม่แล้วปิดบัญชีเดิม');
      }
      qr = { template: String(khqr).trim(), name: info.merchantName, identity };
    }
    const sets = [];
    const params = [];
    if (label !== undefined) {
      const l = String(label).trim();
      if (!l || l.length > 100) throw bad('ชื่อบัญชีต้องยาว 1-100 ตัวอักษร');
      sets.push('label = ?');
      params.push(l);
    }
    if (status !== undefined) {
      if (!['active', 'disabled'].includes(status)) throw bad('สถานะไม่ถูกต้อง');
      const next = status === 'disabled' ? 'disabled' : a.tg_chat_id == null ? 'setup' : a.aba_connected_at ? 'active' : 'waiting_aba';
      sets.push('status = ?');
      params.push(next);
    }
    if (tgAlerts !== undefined) {
      sets.push('tg_alerts = ?');
      params.push(tgAlerts ? 1 : 0);
    }
    if (qr && qr.template !== a.khqr_template) {
      // one statement, before anything else is written: a payment request made after a separate check would
      // still get the old QR (requests also insert only while the QR they were built from is current)
      const res = await this.pool.query(
        `UPDATE ${this.t.accounts} SET khqr_template = ?, khqr_name = ?
          WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ${this.t.intents} WHERE account_id = ? AND pending_slot = 1)`,
        [qr.template, qr.name, id, id],
      );
      if (!res.affectedRows) throw new MerchantError(409, 'pending_payments', 'มีคำขอชำระเงินที่ยังจ่ายได้อยู่ รอให้หมดอายุก่อน');
      await this.audit?.record({
        actor: userActor(actor), merchantId, action: 'account.replace_qr', target: String(id), ip,
        changes: diffChanges(
          { khqr_name: a.khqr_name, khqr_city: cityOf(a.khqr_template) },
          { khqr_name: qr.name, khqr_city: cityOf(qr.template) },
          ['khqr_name', 'khqr_city'],
        ),
        details: { identity: qr.identity, destination: destinationOf(qr.template) },
      });
    }
    if (sets.length) await this.pool.query(`UPDATE ${this.t.accounts} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    this.invalidate();
    const fresh = await this.accountRow(id, merchantId);
    const changes = diffChanges(
      { label: a.label, status: a.status, tg_alerts: Boolean(a.tg_alerts) },
      { label: fresh.label, status: fresh.status, tg_alerts: Boolean(fresh.tg_alerts) },
      ['label', 'status', 'tg_alerts'],
    );
    if (changes) await this.audit?.record({ actor: userActor(actor), merchantId, action: 'account.update', target: String(id), ip, changes });
    return this.publicAccount(fresh);
  }

  /**
   * Account used for a new payment request: the given one (the shop's website lets its customer pick the bank), or
   * else the shop's oldest ready account, so a shop that adds a second account never breaks its integration.
   */
  async accountForPayment(merchantId, accountId = null) {
    const rows = accountId
      ? await this.pool.query(`SELECT * FROM ${this.t.accounts} WHERE id = ? AND merchant_id = ?`, [accountId, merchantId])
      : await this.pool.query(`SELECT * FROM ${this.t.accounts} WHERE merchant_id = ? AND status = 'active' ORDER BY id LIMIT 1`, [merchantId]);
    if (!rows.length) throw new MerchantError(accountId ? 404 : 409, accountId ? 'account_not_found' : 'no_active_account',
      accountId ? 'ไม่พบบัญชีนี้' : 'ร้านนี้ยังไม่มีบัญชีที่พร้อมรับเงิน');
    const a = rows[0];
    if (a.status !== 'active') throw new MerchantError(409, 'account_not_ready', 'บัญชีนี้ยังไม่พร้อมรับเงิน (ต้องผูกกลุ่ม Telegram และเชื่อมแจ้งเตือนธนาคารก่อน)');
    return a;
  }

  // ---------- Telegram group <-> account ----------

  async createPairingCode(accountId, merchantId, actor, ip = null) {
    const a = await this.accountRow(accountId, merchantId);
    if (a.tg_chat_id != null) throw new MerchantError(409, 'already_linked', 'บัญชีนี้ผูกกลุ่ม Telegram แล้ว ยกเลิกการผูกก่อน');
    const code = pairingCode();
    await this.pool.query(
      `UPDATE ${this.t.accounts} SET pairing_code_hash = ?, pairing_expires_at = ? WHERE id = ?`,
      [sha256hex(normalizePairingCode(code)), toDbTime(new Date(Date.now() + PAIRING_TTL_MIN * 60_000), this.tz), accountId],
    );
    await this.audit?.record({ actor: userActor(actor), merchantId, action: 'account.pairing_code', target: String(accountId), ip });
    return { code, expires_in_min: PAIRING_TTL_MIN };
  }

  /** Called by the bot when someone sends "/pair CODE" in a group. */
  async pairChat(code, { chatId, title }) {
    const hash = sha256hex(normalizePairingCode(code));
    const [a] = await this.pool.query(
      `SELECT * FROM ${this.t.accounts} WHERE pairing_code_hash = ? AND pairing_expires_at > NOW(3) AND tg_chat_id IS NULL`,
      [hash],
    );
    if (!a) throw new MerchantError(404, 'invalid_code', 'รหัสไม่ถูกต้องหรือหมดอายุ');
    return this.#attachChat(a, { chatId, title, inviteLink: null, via: 'pairing' });
  }

  /** Called after the platform created a group for this account automatically. */
  async attachCreatedGroup(accountId, merchantId, { chatId, title, inviteLink }) {
    const a = await this.accountRow(accountId, merchantId);
    if (a.tg_chat_id != null) throw new MerchantError(409, 'already_linked', 'บัญชีนี้ผูกกลุ่ม Telegram แล้ว');
    return this.#attachChat(a, { chatId, title, inviteLink, via: 'auto' });
  }

  async #attachChat(a, { chatId, title, inviteLink, via }) {
    try {
      await this.pool.query(
        `UPDATE ${this.t.accounts}
            SET tg_chat_id = ?, tg_chat_title = ?, tg_invite_link = ?, pairing_code_hash = NULL, pairing_expires_at = NULL,
                status = IF(status = 'disabled', 'disabled', IF(aba_connected_at IS NULL, 'waiting_aba', 'active'))
          WHERE id = ?`,
        [Number(chatId), title ? String(title).slice(0, 200) : null, inviteLink, a.id],
      );
    } catch (err) {
      if (err.errno === 1062) throw new MerchantError(409, 'chat_in_use', 'กลุ่มนี้ผูกกับบัญชีอื่นอยู่แล้ว (1 กลุ่มใช้ได้กับ 1 บัญชี)');
      throw err;
    }
    // Payments that arrived in this group before it was linked now belong to the account, if they came from the bot
    // of the account's bank (another bank's stay unrouted); those new to the shop take its fee as it is now (set
    // first, while merchant_id still holds where they were)
    const claimed = await this.pool.query(
      `UPDATE ${this.t.tx} x
          SET x.fee = IF(x.merchant_id <=> ?, x.fee, (SELECT ${feeOf(this.t, 'x', 'm')} FROM ${this.t.merchants} m WHERE m.id = ?)),
              x.merchant_id = ?, x.account_id = ?
        WHERE x.tg_chat_id = ? AND x.account_id IS NULL AND x.bank = ?`,
      [a.merchant_id, a.merchant_id, a.merchant_id, a.id, Number(chatId), a.bank],
    );
    this.invalidate();
    await this.audit?.record({
      merchantId: a.merchant_id, action: 'account.telegram_linked', target: String(chatId),
      changes: { tg_chat_id: [null, String(chatId)] }, details: { account: a.id, via, earlier_payments: claimed.affectedRows },
    });
    return this.publicAccount(await this.accountRow(a.id, a.merchant_id));
  }

  async unlinkChat(accountId, merchantId, actor, ip = null) {
    const a = await this.accountRow(accountId, merchantId);
    await this.pool.query(
      `UPDATE ${this.t.accounts} SET tg_chat_id = NULL, tg_chat_title = NULL, tg_invite_link = NULL, aba_connected_at = NULL,
              status = IF(status = 'disabled', 'disabled', 'setup') WHERE id = ?`,
      [accountId],
    );
    this.invalidate();
    await this.audit?.record({
      actor: userActor(actor), merchantId, action: 'account.telegram_unlinked', target: String(accountId), ip,
      changes: { tg_chat_id: [a.tg_chat_id == null ? null : String(a.tg_chat_id), null] },
    });
    return this.publicAccount(await this.accountRow(accountId, merchantId));
  }

  /** The ABA bot joined or posted in a linked group: the account can take payments. */
  async markAbaConnected(chatId) {
    const res = await this.pool.query(
      `UPDATE ${this.t.accounts}
          SET aba_connected_at = COALESCE(aba_connected_at, NOW(3)),
              status = IF(status IN ('setup', 'waiting_aba'), 'active', status)
        WHERE tg_chat_id = ? AND (aba_connected_at IS NULL OR status IN ('setup', 'waiting_aba'))`,
      [Number(chatId)],
    );
    if (res.affectedRows) this.invalidate();
    return res.affectedRows > 0;
  }

  async touchNotification(accountId) {
    await this.pool.query(`UPDATE ${this.t.accounts} SET last_notification_at = NOW(3) WHERE id = ?`, [accountId]);
  }

  invalidate() {
    this.#cacheAt = 0;
  }

  /** Every Telegram group linked to an account, with its shop (the System page's list of groups). */
  async telegramGroups() {
    const rows = await this.pool.query(
      `SELECT a.id, a.label, a.bank, a.status, a.tg_chat_id, a.tg_chat_title, a.tg_alerts,
              m.id AS merchant_id, m.name AS merchant_name, m.status AS merchant_status
         FROM ${this.t.accounts} a JOIN ${this.t.merchants} m ON m.id = a.merchant_id
        WHERE a.tg_chat_id IS NOT NULL ORDER BY m.name, a.id`,
    );
    return rows.map((r) => ({
      chat_id: String(r.tg_chat_id), title: r.tg_chat_title ?? null, account_id: r.id, label: r.label, bank: r.bank ?? 'ABA',
      account_status: r.status, merchant_id: r.merchant_id, merchant_name: r.merchant_name, merchant_status: r.merchant_status,
      alerts: Boolean(r.tg_alerts),
    }));
  }

  /**
   * chat id -> { accountId, merchantId, khqrName, bank, accountNumbers, status, alerts }, refreshed every 15 s or after
   * a change. bank / accountNumbers: what the account's QR says, so alerts from another bank's bot or into another
   * account are flagged.
   */
  async resolveChat(chatId) {
    if (Date.now() - this.#cacheAt > 15_000) {
      const rows = await this.pool.query(
        `SELECT a.id, a.merchant_id, a.khqr_name, a.bank, a.khqr_template, a.status, a.tg_chat_id, a.tg_alerts,
                m.status AS merchant_status, m.name AS merchant_name
           FROM ${this.t.accounts} a JOIN ${this.t.merchants} m ON m.id = a.merchant_id WHERE a.tg_chat_id IS NOT NULL`,
      );
      this.#chatCache = new Map(rows.map((r) => [String(r.tg_chat_id), {
        accountId: r.id, merchantId: r.merchant_id, khqrName: r.khqr_name, bank: r.bank, accountNumbers: accountNumbersOf(r.khqr_template),
        status: r.status, merchantStatus: r.merchant_status, merchantName: r.merchant_name, alerts: Boolean(r.tg_alerts),
      }]));
      this.#cacheAt = Date.now();
    }
    return this.#chatCache.get(String(chatId)) ?? null;
  }
}
