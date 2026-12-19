import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import QRCode from 'qrcode';
import { bankName } from './banks.js';
import { bankLogoPaths } from './bank-logos.js';
import {
  can, MERCHANT_PERMISSIONS, ROLES, PLATFORM_PERMISSIONS, PLATFORM_MENUS, PLATFORM_ROLES, ALL_SHOPS_PERMISSIONS, isPlatformUser, isPlatformSide,
  staffShopIds, seesShop, idList, SHOP_ACCESS_PERMISSIONS,
} from './rbac.js';
import { safeEqual, otpauthUri } from './security.js';
import { Reports } from './reports.js';
import { decodeQrImage } from './qrdecode.js';
import { userActor, diffChanges } from './audit.js';
import { annotateRequest } from './request-context.js';
import { registerLogRoutes } from './console-logs.js';

export class ConsoleError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const day = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
/** Long lists: 1-based page, page size (the console offers 25 / 50 / 100) and the search box. */
const paging = {
  page: { type: 'integer', minimum: 1, maximum: 100_000, default: 1 },
  page_size: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  q: { type: 'string', maxLength: 100 },
};
const reasonField = { type: 'string', minLength: 3, maxLength: 500 };
const trxParam = { type: 'string', pattern: '^[0-9A-Za-z]{4,40}$' };
const publicIdParam = { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' };
/** Corrections on money need a real explanation, not just spaces. */
function reasonOf(req) {
  const why = String(req.body?.reason ?? '').trim();
  if (why.length < 3) throw new ConsoleError(400, 'invalid_request', 'ต้องใส่เหตุผลอย่างน้อย 3 ตัวอักษร');
  return why;
}
const idParam = (name) => ({ type: 'object', properties: { [name]: { type: 'integer', minimum: 1 } } });

/**
 * JSON API behind the admin console (/admin/api/*). Cookie session + CSRF header + Origin check on every
 * change; role permissions on every route; merchant users can only ever see their own merchant.
 */
export function registerConsoleApi(app, deps) {
  const {
    config, users, merchants, apiKeys, intents, reports, audit, webhook, groupCreator, telegramPanel = null, botInfo, txAdmin,
    shopAdmin = null,
  } = deps;
  const secure = config.security.cookieSecure;
  const COOKIE = secure ? '__Host-aba_sid' : 'aba_sid';
  const maxAge = config.security.sessionMaxHours * 3600;

  const readCookie = (req) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE.replace(/[-_]/g, (c) => `\\${c}`)}=([^;]+)`).exec(req.headers.cookie ?? '');
    return m ? decodeURIComponent(m[1]) : null;
  };
  const setCookie = (reply, value, age) => reply.header('set-cookie',
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict;${secure ? ' Secure;' : ''} Max-Age=${age}`);

  /** Session + CSRF + forced steps (password change; 2FA setup for the superadmin and platform staff). */
  const session = async (req) => {
    const token = readCookie(req);
    const auth = await users.authenticate(token);
    if (!auth) throw new ConsoleError(401, 'unauthorized', 'กรุณาเข้าสู่ระบบ');
    annotateRequest({ actor: userActor(auth.user), merchantId: auth.user.merchant_id ?? null });
    if (!auth.session.mfa_ok) throw new ConsoleError(401, 'mfa_required', 'กรุณายืนยันรหัส 2FA');
    if (req.method !== 'GET' && req.method !== 'HEAD' && !safeEqual(req.headers['x-csrf-token'], auth.session.csrf)) {
      throw new ConsoleError(403, 'csrf', 'คำขอไม่ถูกต้อง (CSRF) โหลดหน้าใหม่แล้วลองอีกครั้ง');
    }
    const opts = req.routeOptions.config ?? {};
    if (auth.user.must_change_password && !opts.allowPasswordChange) {
      throw new ConsoleError(403, 'password_change_required', 'ต้องเปลี่ยนรหัสผ่านก่อนใช้งาน');
    }
    if ((auth.user.is_superadmin || isPlatformUser(auth.user)) && !auth.user.totp_enabled && !opts.allowMfaSetup) {
      throw new ConsoleError(403, 'mfa_setup_required', 'ต้องเปิด 2FA ก่อนใช้งาน');
    }
    req.user = auth.user;
    req.session = auth.session;
    req.token = token;
  };
  /** Every one of the rights (e.g. a report that lists single payments needs the report and the payment right). */
  const needAll = (...permissions) => async (req) => {
    if (!permissions.every((p) => can(req.user, p))) throw new ConsoleError(403, 'forbidden', 'ไม่มีสิทธิ์ทำรายการนี้');
  };
  const need = (permission) => async (req) => {
    if (!can(req.user, permission)) throw new ConsoleError(403, 'forbidden', 'ไม่มีสิทธิ์ทำรายการนี้');
  };
  const needAny = (...permissions) => async (req) => {
    if (!permissions.some((p) => can(req.user, p))) throw new ConsoleError(403, 'forbidden', 'ไม่มีสิทธิ์ทำรายการนี้');
  };
  const superadmin = async (req) => {
    if (!req.user.is_superadmin) throw new ConsoleError(403, 'forbidden', 'เฉพาะ superadmin');
  };
  /** Platform fees are the superadmin's alone: no permission grants them, so no other role ever gets fee data. */
  const seesFees = (req) => Boolean(req.user?.is_superadmin);
  /**
   * The fee of each payment on a shop's received page (list and CSV): the superadmin, and the shop's own users.
   * Platform staff never, whatever rights they have (they reach shops through merchantScope, not merchant_id).
   */
  const seesShopFees = (req) => seesFees(req) || (req.user?.merchant_id != null && req.user.merchant_id === req.mid);
  /** Platform menus: the user needs one of these platform rights (the superadmin has all of them). */
  const needPlatform = (...keys) => async (req) => {
    if (!keys.some((k) => can(req.user, k))) throw new ConsoleError(403, 'forbidden', 'ไม่มีสิทธิ์ทำรายการนี้');
  };
  const platformSide = async (req) => {
    if (!isPlatformSide(req.user)) throw new ConsoleError(403, 'forbidden', 'ไม่มีสิทธิ์ทำรายการนี้');
  };
  /**
   * The shops a platform request may see: null = every shop, else the staff member's list. Lists, reports, exports
   * and logs of every shop keep to it.
   */
  const shopsOf = (req) => staffShopIds(req.user);
  /** A shop a platform route names (in its path or a filter) must be one the user sees; to anyone else it does not exist. */
  const assertShop = (req, merchantId) => {
    if (!seesShop(req.user, merchantId)) throw new ConsoleError(404, 'not_found', 'ไม่พบร้านค้า');
  };
  const shopParam = async (req) => assertShop(req, req.params.id);
  /** Routes about every shop at once (money of no shop yet, the bot all shops share, a new shop): never for a list. */
  const everyShop = async (req) => {
    if (shopsOf(req) != null) throw new ConsoleError(403, 'forbidden', 'ทำได้เฉพาะผู้ที่เห็นทุกร้าน');
  };
  const SHOP_ACCESS = SHOP_ACCESS_PERMISSIONS;
  /**
   * /m/:mid/... : the superadmin = any merchant; platform staff with shop rights = any merchant, or only those of their
   * list; everyone else = only their own.
   */
  const merchantScope = async (req) => {
    const mid = Number(req.params.mid);
    const staffMayOpen = isPlatformUser(req.user) && SHOP_ACCESS.some((k) => can(req.user, k));
    const mayOpen = req.user.is_superadmin || (staffMayOpen ? seesShop(req.user, mid) : req.user.merchant_id === mid);
    if (!mayOpen) throw new ConsoleError(404, 'not_found', 'ไม่พบข้อมูล');
    if (!(await merchants.getRow(mid))) throw new ConsoleError(404, 'not_found', 'ไม่พบร้านค้า');
    req.mid = mid;
    annotateRequest({ merchantId: mid });
  };
  const route = (method, url, opts, handler) => app.route({ method, url: `/admin/api${url}`, ...opts, handler });
  const readQrImage = (dataUrl) => {
    try {
      return decodeQrImage(Buffer.from(String(dataUrl).replace(/^data:[^,]*,/, ''), 'base64'));
    } catch (err) {
      throw new ConsoleError(400, 'invalid_image', err.message);
    }
  };

  // Every change through the console must come from the console's own page (in addition to SameSite=Strict
  // cookies and the CSRF header): browsers always send Origin on cross-site POSTs.
  let publicHost = null;
  try {
    publicHost = new URL(config.http.publicBaseUrl).host;
  } catch { /* not set */ }
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/admin/api/') || req.method === 'GET' || req.method === 'HEAD') return;
    const origin = req.headers.origin;
    if (!origin) return;
    let host = null;
    try {
      host = new URL(origin).host;
    } catch { /* invalid */ }
    const allowed = [req.headers.host, req.headers['x-forwarded-host'], publicHost].filter(Boolean);
    if (!host || !allowed.includes(host)) throw new ConsoleError(403, 'bad_origin', 'คำขอไม่ถูกต้อง (origin)');
  });
  const authed = (...extra) => ({ preHandler: [session, ...extra] });
  /** Shop route only the superadmin may use (issuing API credentials). */
  const superScoped = (extra = {}) => ({ preHandler: [session, merchantScope, superadmin], ...extra });
  const scoped = (permission, extra = {}) => ({ preHandler: [session, merchantScope, need(permission)], ...extra });
  const actor = (req) => req.user;
  const csv = (reply, name, body) => reply
    .type('text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${name}"`)
    .send(body);

  // ---------- sign in / out ----------

  route('POST', '/login', {
    schema: { body: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', maxLength: 200 }, password: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => {
    const r = await users.login({ email: req.body.email, password: req.body.password, ip: req.ip, userAgent: req.headers['user-agent'] });
    setCookie(reply, r.token, maxAge);
    return { ok: true, mfa_required: r.mfaRequired, user: r.user };
  });

  route('POST', '/login/totp', {
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 10 } } } },
  }, async (req) => {
    await users.verifyLoginTotp(readCookie(req), req.body.code, req.ip);
    return { ok: true };
  });

  route('POST', '/logout', {}, async (req, reply) => {
    await users.logout(readCookie(req));
    setCookie(reply, '', 0);
    return { ok: true };
  });

  route('GET', '/me', { ...authed(), config: { allowPasswordChange: true, allowMfaSetup: true } }, async (req) => ({
    ok: true,
    user: users.publicUser(req.user),
    csrf: req.session.csrf,
    merchant: req.user.merchant_id ? await merchants.get(req.user.merchant_id) : null,
    features: { auto_groups: Boolean(groupCreator), bot_username: botInfo()?.username ?? null, bank_logos: bankLogoPaths() },
  }));

  route('PATCH', '/me', {
    ...authed(),
    schema: { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', maxLength: 150 } } } },
  }, async (req) => ({ ok: true, data: await users.updateProfile(req.user, req.body) }));

  route('POST', '/me/email', {
    ...authed(),
    schema: {
      body: {
        type: 'object', required: ['email', 'password'], additionalProperties: false,
        properties: { email: { type: 'string', maxLength: 254 }, password: { type: 'string', maxLength: 200 }, code: { type: 'string', maxLength: 10 } },
      },
    },
  }, async (req) => ({ ok: true, data: await users.changeEmail(req.user, req.body, req.token) }));

  route('POST', '/me/password', {
    ...authed(),
    config: { allowPasswordChange: true, allowMfaSetup: true },
    schema: { body: { type: 'object', required: ['current', 'next'], properties: { current: { type: 'string', maxLength: 200 }, next: { type: 'string', maxLength: 200 } } } },
  }, async (req) => {
    await users.changePassword(req.user, req.body.current, req.body.next, req.token, req.ip);
    return { ok: true };
  });

  route('POST', '/me/totp/setup', { ...authed(), config: { allowMfaSetup: true } }, async (req) => {
    const { secret, uri } = await users.totpSetup(req.user);
    return { ok: true, secret, uri };
  });

  route('GET', '/me/totp/qr.png', { ...authed(), config: { allowMfaSetup: true } }, async (req, reply) => {
    const fresh = await users.getById(req.user.id);
    if (fresh.totp_enabled || !fresh.totp_secret_enc) throw new ConsoleError(404, 'not_found', 'ไม่มีการตั้งค่า 2FA ที่รอยืนยัน');
    const uri = otpauthUri({ secret: users.vault.decrypt(fresh.totp_secret_enc), account: fresh.email, issuer: users.issuer });
    const png = await QRCode.toBuffer(uri, { type: 'png', margin: 2, width: 320 });
    return reply.type('image/png').header('cache-control', 'no-store').send(png);
  });

  route('POST', '/me/totp/enable', {
    ...authed(),
    config: { allowMfaSetup: true },
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 10 } } } },
  }, async (req) => {
    await users.totpEnable(req.user, req.body.code, req.ip);
    return { ok: true };
  });

  route('POST', '/me/totp/disable', {
    ...authed(),
    schema: { body: { type: 'object', required: ['password', 'code'], properties: { password: { type: 'string', maxLength: 200 }, code: { type: 'string', maxLength: 10 } } } },
  }, async (req) => {
    await users.totpDisable(req.user, req.body.password, req.body.code, req.ip);
    return { ok: true };
  });

  route('GET', '/meta', authed(), async (req) => ({
    ok: true,
    permissions: MERCHANT_PERMISSIONS,
    roles: Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, v])),
    // all_shops: the platform rights staff limited to some shops never hold (the staff dialogs mark them)
    platform: isPlatformSide(req.user)
      ? { permissions: PLATFORM_PERMISSIONS, menus: PLATFORM_MENUS, roles: PLATFORM_ROLES, all_shops: ALL_SHOPS_PERMISSIONS } : undefined,
  }));

  // ---------- platform staff (only the superadmin manages them) ----------

  const staffBody = {
    type: 'object',
    additionalProperties: false,
    properties: {
      email: { type: 'string', maxLength: 254 }, name: { type: 'string', maxLength: 150 }, role: { type: 'string', maxLength: 40 },
      permissions: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 60 } }, status: { type: 'string', enum: ['active', 'disabled'] },
      // the only shops and the shop groups the person may see; both null = every shop (also those added later)
      merchant_ids: { type: ['array', 'null'], maxItems: 1000, items: { type: 'integer', minimum: 1 } },
      group_ids: { type: ['array', 'null'], maxItems: 1000, items: { type: 'integer', minimum: 1 } },
    },
  };
  const staffTarget = async (id) => {
    const u = await users.getById(id);
    if (!u || !isPlatformUser(u)) throw new ConsoleError(404, 'not_found', 'ไม่พบผู้ใช้');
  };
  route('POST', '/platform-users', { ...authed(superadmin), schema: { body: { ...staffBody, required: ['email', 'name', 'role'] } } },
    async (req, reply) => {
      const r = await users.createPlatformUser(req.body, actor(req));
      return reply.code(201).send({ ok: true, data: r.user, temporary_password: r.temporaryPassword });
    });
  route('PATCH', '/platform-users/:id', { ...authed(superadmin), schema: { params: idParam('id'), body: staffBody } },
    async (req) => ({ ok: true, data: await users.updatePlatformUser(req.params.id, req.body, actor(req)) }));
  route('POST', '/platform-users/:id/reset-password', { ...authed(superadmin), schema: { params: idParam('id') } }, async (req) => {
    await staffTarget(req.params.id);
    return { ok: true, temporary_password: await users.resetPassword(req.params.id, actor(req), req.ip) };
  });
  route('POST', '/platform-users/:id/reset-2fa', {
    ...authed(superadmin),
    schema: { params: idParam('id'), body: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', maxLength: 500 } } } },
  }, async (req) => {
    await staffTarget(req.params.id);
    await users.resetTotp(req.params.id, actor(req), { reason: req.body?.reason?.trim() || null });
    return { ok: true };
  });

  // ---------- platform (superadmin and staff, each route by its platform right) ----------

  route('GET', '/global/summary', authed(needPlatform('platform.overview.view')), async (req) => ({
    ok: true, data: await reports.summary(null, { shops: shopsOf(req) }),
  }));

  // named fields only: nothing else of the query string reaches the report
  const byMerchantArgs = (req) => ({ from: req.query.from, to: req.query.to, shops: shopsOf(req) });
  route('GET', '/global/report', {
    ...authed(needPlatform('platform.reports.view')),
    schema: { querystring: { type: 'object', properties: { from: day, to: day } } },
  }, async (req) => ({ ok: true, ...(await reports.byMerchant(byMerchantArgs(req))) }));

  route('GET', '/global/report.csv', {
    ...authed(needPlatform('platform.reports.view')),
    schema: { querystring: { type: 'object', properties: { from: day, to: day } } },
  }, async (req, reply) => {
    const r = await reports.byMerchant(byMerchantArgs(req));
    await audit.record({ actor: userActor(actor(req)), action: 'report.export_global', ip: req.ip, details: r.range });
    return csv(reply, `report-all-${r.range.from}_${r.range.to}.csv`, Reports.csv(r.rows, [
      ['code', 'merchant code'], ['name', 'merchant'], ['currency', 'currency'], ['count', 'payments'], ['total', 'total'],
      ['linked_count', 'linked to orders'], ['linked_total', 'linked total'],
    ]));
  });

  route('GET', '/global/dashboard', {
    ...authed(needPlatform('platform.overview.view')),
    schema: { querystring: { type: 'object', properties: { from: day, to: day } } },
  }, async (req) => ({
    ok: true,
    // per-shop totals are the all-shops report
    ...(await reports.dashboard({
      merchantId: null, shops: shopsOf(req), from: req.query.from, to: req.query.to, topShops: can(req.user, 'platform.reports.view'),
      withFees: seesFees(req),
    })),
  }));

  // per-shop daily rows: the all-shops report
  route('GET', '/global/daily', {
    ...authed(needPlatform('platform.reports.view')),
    schema: { querystring: { type: 'object', properties: { from: day, to: day } } },
  }, async (req) => ({ ok: true, ...(await reports.daily({ merchantId: null, shops: shopsOf(req), from: req.query.from, to: req.query.to })) }));

  route('GET', '/merchants', authed(platformSide), async (req) => {
    const list = (await merchants.list()).filter((m) => seesShop(req.user, m.id));
    if (seesFees(req)) {
      // the superadmin: each shop's own fee rate (null = the platform default) and the rate it pays
      const [rates, defaultRate] = await Promise.all([merchants.feeRates(), merchants.feeDefault()]);
      const own = new Map(rates.map((f) => [f.merchant_id, f.fee_rate]));
      return {
        ok: true,
        fee_default: defaultRate,
        data: list.map((m) => ({ ...m, fee_rate: own.get(m.id) ?? null, fee_rate_now: own.get(m.id) ?? defaultRate })),
      };
    }
    if (can(req.user, 'platform.merchants.view')) return { ok: true, data: list };
    // everyone else on the platform side needs names for filters and shop pages, nothing more
    return { ok: true, data: list.map(({ id, code, name, status }) => ({ id, code, name, status })) };
  });

  const groupField = { type: ['integer', 'null'], minimum: 1 };
  /** A shop's group decides which staff see it: only the superadmin sets it. */
  const groupBySuperadmin = async (req) => {
    if (req.body?.group_id !== undefined && !req.user.is_superadmin) throw new ConsoleError(403, 'forbidden', 'เฉพาะ superadmin');
  };
  // a new shop is in nobody's list: staff limited to some shops cannot add one
  route('POST', '/merchants', {
    ...authed(needPlatform('platform.merchants.edit'), everyShop, groupBySuperadmin),
    schema: {
      body: {
        type: 'object',
        required: ['name', 'owner_email', 'owner_name'],
        additionalProperties: false, // the shop code is generated
        properties: { name: { type: 'string' }, owner_email: { type: 'string' }, owner_name: { type: 'string' }, group_id: groupField },
      },
    },
  }, async (req, reply) => {
    const r = await merchants.create({
      name: req.body.name, owner: { email: req.body.owner_email, name: req.body.owner_name }, groupId: req.body.group_id ?? null,
    }, actor(req), req.ip);
    return reply.code(201).send({ ok: true, data: r.merchant, owner: r.owner.user, temporary_password: r.owner.temporaryPassword });
  });

  route('PATCH', '/merchants/:id', {
    ...authed(needPlatform('platform.merchants.edit'), shopParam, groupBySuperadmin),
    schema: {
      params: idParam('id'),
      body: { type: 'object', properties: { name: { type: 'string' }, status: { type: 'string', enum: ['active', 'suspended'] }, group_id: groupField } },
    },
  }, async (req) => {
    const { group_id: groupId, ...changes } = req.body;
    if (groupId !== undefined) await merchants.setGroup(req.params.id, groupId, actor(req), req.ip);
    await merchants.update(req.params.id, changes, actor(req), req.ip);
    return { ok: true, data: await merchants.get(req.params.id, { withGroup: true }) };
  });

  // ---------- shop groups (the superadmin's; staff see the names of the groups of shops they see) ----------

  route('GET', '/groups', authed(platformSide), async (req) => {
    const groups = await merchants.listGroups();
    const shops = shopsOf(req);
    if (shops == null) return { ok: true, data: groups };
    // limited staff: their groups and those of the shops they see, counting only the shops they see
    const seen = new Map();
    for (const m of await merchants.list()) if (m.group_id != null && shops.includes(m.id)) seen.set(m.group_id, (seen.get(m.group_id) ?? 0) + 1);
    const mine = new Set(idList(req.user.group_ids) ?? []);
    return { ok: true, data: groups.filter((g) => seen.has(g.id) || mine.has(g.id)).map((g) => ({ ...g, shops: seen.get(g.id) ?? 0 })) };
  });
  const groupBody = { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', maxLength: 200 } } } };
  route('POST', '/groups', { ...authed(superadmin), schema: groupBody }, async (req, reply) => reply.code(201).send({
    ok: true, data: await merchants.createGroup(req.body.name, actor(req), req.ip),
  }));
  route('PATCH', '/groups/:id', { ...authed(superadmin), schema: { params: idParam('id'), ...groupBody } }, async (req) => ({
    ok: true, data: await merchants.renameGroup(req.params.id, req.body.name, actor(req), req.ip),
  }));
  route('DELETE', '/groups/:id', { ...authed(superadmin), schema: { params: idParam('id') } }, async (req) => ({
    ok: true, data: await merchants.deleteGroup(req.params.id, actor(req), req.ip),
  }));

  route('POST', '/merchants/:id/owner', {
    ...authed(needPlatform('platform.merchants.edit'), shopParam),
    schema: {
      params: idParam('id'),
      body: {
        type: 'object', required: ['email', 'name'], additionalProperties: false,
        properties: { email: { type: 'string' }, name: { type: 'string' } },
      },
    },
  }, async (req, reply) => {
    const r = await merchants.addOwner(req.params.id, req.body, actor(req), req.ip);
    return reply.code(201).send({ ok: true, data: r.user, temporary_password: r.temporaryPassword });
  });

  // where a payment can go: for whoever may move payments (no Telegram or ABA details)
  route('GET', '/merchants/:id/accounts', {
    ...authed(needPlatform('platform.unrouted.edit', 'platform.shops.view'), shopParam),
    schema: { params: idParam('id') },
  }, async (req) => ({
    ok: true,
    data: (await merchants.listAccounts(req.params.id)).map(({ id, bank, label, khqr_name, status }) => ({ id, bank, label, khqr_name, status })),
  }));

  route('GET', '/users', authed(needPlatform('platform.users.view')), async (req) => {
    const list = await users.listUsers(null);
    const shops = shopsOf(req);
    // staff limited to some shops: the people of those shops, not the platform team
    return { ok: true, data: shops == null ? list : list.filter((u) => u.kind === 'shop' && shops.includes(u.merchant_id)) };
  });

  route('GET', '/unrouted', {
    ...authed(needPlatform('platform.unrouted.view'), everyShop),
    schema: { querystring: { type: 'object', properties: paging } },
  }, async (req) => {
    const { rows, total } = await reports.transactionPage({ unrouted: true, q: req.query.q, page: req.query.page, pageSize: req.query.page_size });
    return { ok: true, data: rows, total, page: req.query.page, page_size: req.query.page_size };
  });

  // ---------- the platform bot: status for platform staff, recovery for the superadmin ----------

  /** Linked groups (with their shop), the platform chat, and any other chat with notices, each with its notice line. */
  const telegramGroups = async (telegram) => {
    const stats = new Map((telegram.notices?.chats ?? []).map((c) => [c.chat_id, c]));
    const rows = (await merchants.telegramGroups()).map((g) => ({ ...g, notices: stats.get(g.chat_id) ?? null }));
    if (telegram.platform_chat) rows.unshift({ chat_id: telegram.platform_chat, platform: true, notices: stats.get(telegram.platform_chat) ?? null });
    const known = new Set(rows.map((r) => r.chat_id));
    for (const [id, c] of stats) if (!known.has(id) && (c.pending || c.last_error)) rows.push({ chat_id: id, unknown: true, notices: c });
    return rows;
  };
  route('GET', '/system', authed(needPlatform('platform.system.view'), everyShop), async () => {
    const telegram = telegramPanel ? await telegramPanel.status() : { enabled: false };
    if (telegram.enabled) telegram.groups = await telegramGroups(telegram);
    return {
      ok: true,
      telegram,
      bot: botInfo(),
      auto_groups: groupCreator ? 'ready' : 'off',
      uptime_sec: Math.round(process.uptime()),
    };
  });
  const chatBody = (required) => ({
    body: {
      type: 'object', additionalProperties: false, required: required ? ['chat_id'] : [],
      properties: { chat_id: { type: 'string', pattern: '^-?\\d{1,20}$' } },
    },
  });
  const panel = () => {
    if (!telegramPanel?.enabled) throw new ConsoleError(409, 'telegram_off', 'ยังไม่ได้ตั้งบอท Telegram');
    return telegramPanel;
  };
  const botAction = (action, target, details) => (req) => audit.record({
    actor: userActor(actor(req)), merchantId: null, action, target, ip: req.ip, details,
  });
  route('POST', '/system/telegram/reconnect', authed(superadmin), async (req) => {
    const r = await panel().reconnect();
    await botAction('system.bot_reconnect', null, { retried: r.retried })(req);
    return { ok: true, data: r };
  });
  route('POST', '/system/telegram/retry', { ...authed(superadmin), schema: chatBody(false) }, async (req) => {
    const chatId = req.body?.chat_id ?? null;
    const r = await panel().retry(chatId);
    await botAction('system.notices_retry', chatId, { rows: r.rows })(req);
    return { ok: true, data: r };
  });
  route('POST', '/system/telegram/drop', { ...authed(superadmin), schema: chatBody(false) }, async (req) => {
    const chatId = req.body?.chat_id ?? null;
    const r = await panel().drop(chatId);
    await botAction('system.notices_dropped', chatId, { rows: r.rows })(req);
    return { ok: true, data: r };
  });
  route('POST', '/system/telegram/test', { ...authed(superadmin), schema: chatBody(true) }, async (req) => {
    const r = await panel().test(req.body.chat_id);
    await botAction('system.bot_test', req.body.chat_id, { sent: r.send.ok, member: r.member.status ?? null, error: r.send.error ?? r.member.error ?? null })(req);
    return { ok: true, data: r };
  });

  // ---------- merchant scope ----------

  route('GET', '/m/:mid', scoped('overview.view', { schema: { params: idParam('mid') } }), async (req) => ({
    ok: true, data: await merchants.get(req.mid),
  }));

  route('PATCH', '/m/:mid', scoped('merchant.manage', {
    schema: { params: idParam('mid'), body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', maxLength: 150 } } } },
  }), async (req) => ({ ok: true, data: await merchants.update(req.mid, { name: req.body.name }, actor(req), req.ip) }));

  route('GET', '/m/:mid/summary', scoped('overview.view', { schema: { params: idParam('mid') } }), async (req) => ({
    ok: true, data: await reports.summary(req.mid),
  }));

  const txQuery = {
    type: 'object',
    properties: {
      account_id: { type: 'integer', minimum: 1 },
      from: day,
      to: day,
      status: { type: 'string', enum: ['all', 'linked', 'unlinked', 'flagged', 'reviewed'], default: 'all' },
      ...paging,
    },
  };
  const txArgs = (req) => ({
    merchantId: req.mid, accountId: req.query.account_id, from: req.query.from, to: req.query.to, status: req.query.status, q: req.query.q,
  });

  route('GET', '/m/:mid/transactions', scoped('transactions.view', {
    // count=0: no total (the overview's latest list has no pager)
    schema: { params: idParam('mid'), querystring: { ...txQuery, properties: { ...txQuery.properties, count: { type: 'integer', enum: [0, 1], default: 1 } } } },
  }), async (req) => {
    const { rows, total } = await reports.transactionPage({
      ...txArgs(req), page: req.query.page, pageSize: req.query.page_size, count: req.query.count === 1,
      withOrders: can(req.user, 'payments.view'), // the order's QR amount, price, time and customer are payment-request data
      withFees: seesShopFees(req),
    });
    return { ok: true, data: rows, total, page: req.query.page, page_size: req.query.page_size };
  });

  // everything the filters and the search find (up to 10,000 rows), whatever page the screen shows
  route('GET', '/m/:mid/transactions.csv', scoped('transactions.export', { schema: { params: idParam('mid'), querystring: txQuery } }),
    async (req, reply) => {
      const { text, rows, total } = await reports.transactionsCsv({ ...txArgs(req), withFees: seesShopFees(req) });
      await audit.record({ actor: userActor(actor(req)), merchantId: req.mid, action: 'transactions.export', ip: req.ip, details: { rows, total } });
      return csv(reply, `transactions-${req.mid}.csv`, text);
    });

  route('GET', '/m/:mid/payments', scoped('payments.view', {
    schema: {
      params: idParam('mid'),
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'paid', 'expired', 'cancelled'] },
          account_id: { type: 'integer', minimum: 1 },
          ...paging,
        },
      },
    },
  }), async (req) => {
    const { rows, total } = await intents.page({
      merchantId: req.mid, status: req.query.status, accountId: req.query.account_id, q: req.query.q, page: req.query.page, pageSize: req.query.page_size,
      withPayments: can(req.user, 'transactions.view'), // payer and the money received are received-payment data
    });
    return { ok: true, data: rows, total, page: req.query.page, page_size: req.query.page_size };
  });

  // the QR of a request the shop can still be paid on, for the console's details dialog (the public /pay/<id>/qr.png
  // would be logged as a customer opening the pay page)
  route('GET', '/m/:mid/payments/:id/qr.png', scoped('payments.view', {
    schema: { params: { type: 'object', properties: { mid: { type: 'integer', minimum: 1 }, id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' } } } },
  }), async (req, reply) => {
    const row = await intents.getRowByPublicId(req.params.id);
    if (!row || row.merchant_id !== req.mid) throw new ConsoleError(404, 'not_found', 'ไม่พบข้อมูล');
    if (intents.toPublic(row).status !== 'pending') return reply.code(410).send({ ok: false, error: 'gone' });
    const png = await QRCode.toBuffer(row.qr_string, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 480 });
    return reply.type('image/png').header('cache-control', 'no-store').send(png);
  });

  route('GET', '/m/:mid/dashboard', scoped('overview.view', {
    schema: { params: idParam('mid'), querystring: { type: 'object', properties: { from: day, to: day } } },
  }), async (req) => {
    // without reports: no daily series, and only ranges inside the last 30 days the overview always showed (clamped;
    // a range left empty by the clamp falls back to the 30 days)
    const reportsOk = can(req.user, 'reports.view');
    let { from, to } = req.query;
    if (!reportsOk) {
      const last = reports.range();
      from = from && from > last.from ? from : last.from;
      to = to && to < last.to ? to : last.to;
      if (from > to) ({ from, to } = last);
    }
    return { ok: true, ...(await reports.dashboard({ merchantId: req.mid, from, to, daily: reportsOk, withFees: seesFees(req) })) };
  });

  // ---------- report pages: daily, monthly, statement, amounts (shop: /m/:mid/reports/*, platform: /global/reports/*) ----------

  const currencyQ = { type: 'string', enum: ['USD', 'KHR'] };
  const rangeQ = { from: day, to: day, currency: currencyQ };
  const monthQ = { month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' }, currency: currencyQ };
  const statementQ = { ...rangeQ, account_id: { type: 'integer', minimum: 1 }, ...paging };
  const amountsQ = { ...rangeQ, kind: { type: 'string', enum: ['requests', 'received'], default: 'requests' } };
  const shopFilter = { merchant_id: { type: 'integer', minimum: 1 } };
  // additionalProperties false: a key the route does not name (e.g. merchantId) is refused, never passed on
  const qs = (properties) => ({ type: 'object', additionalProperties: false, properties });
  const rangeArgs = (req) => ({ from: req.query.from, to: req.query.to, currency: req.query.currency });
  const monthArgs = (req) => ({ month: req.query.month, currency: req.query.currency });
  const amountArgs = (req) => ({ ...rangeArgs(req), kind: req.query.kind });
  // daily and monthly: the superadmin also gets the platform fees of received, matched and not matched money
  const dailyArgs = (req) => ({ ...rangeArgs(req), withFees: seesFees(req) });
  const monthlyArgs = (req) => ({ ...monthArgs(req), withFees: seesFees(req) });
  const flat = (r) => ({
    received_count: r.received.count, received_total: r.received.total, matched_count: r.matched.count, matched_total: r.matched.total,
    unmatched_count: r.unmatched.count, unmatched_total: r.unmatched.total, requests_created: r.requests.created, requests_paid: r.requests.paid,
    ...(r.received.fee === undefined ? {} : { received_fee: r.received.fee, matched_fee: r.matched.fee, unmatched_fee: r.unmatched.fee }),
  });
  /** The money columns of the daily and monthly CSV; fees (the superadmin's report only) after each part. */
  const moneyColumns = (d) => {
    const fee = (key, label) => (d.totals.received.fee === undefined ? [] : [[key, label]]);
    return [
      ['received_count', 'received'], ['received_total', 'received amount'], ...fee('received_fee', 'fees'),
      ['matched_count', 'matched'], ['matched_total', 'matched amount'], ...fee('matched_fee', 'matched fees'),
      ['unmatched_count', 'not matched'], ['unmatched_total', 'not matched amount'], ...fee('unmatched_fee', 'not matched fees'),
      ['requests_created', 'requests created'], ['requests_paid', 'requests paid'],
    ];
  };
  /** withBank: the shop's report, one row per account, gets the account's bank as the last column. */
  const dailyCsv = (d, { withBank = false } = {}) => Reports.csv(
    d.rows.map((r) => ({ name: r.name, currency: d.currency, ...flat(r), prev: r.prev_received_total, bank: r.bank })),
    [['name', 'name'], ['currency', 'currency'], ...moneyColumns(d), ['prev', `received ${d.previous.from}..${d.previous.to}`], ...(withBank ? [['bank', 'bank']] : [])],
  );
  const monthlyCsv = (d) => Reports.csv(d.days.map((x) => ({ day: x.day, currency: d.currency, ...flat(x) })), [['day', 'day'], ['currency', 'currency'], ...moneyColumns(d)]);
  const exported = (req, report, range, global = false) => audit.record({
    actor: userActor(actor(req)), ...(global ? {} : { merchantId: req.mid }), action: global ? 'report.export_global' : 'report.export', ip: req.ip, details: { report, ...range },
  });

  // shop
  route('GET', '/m/:mid/reports/daily', scoped('reports.view', { schema: { params: idParam('mid'), querystring: qs(rangeQ) } }),
    async (req) => ({ ok: true, ...(await reports.reportDaily({ merchantId: req.mid, ...dailyArgs(req) })) }));
  route('GET', '/m/:mid/reports/daily.csv', scoped('reports.export', { schema: { params: idParam('mid'), querystring: qs(rangeQ) } }), async (req, reply) => {
    const d = await reports.reportDaily({ merchantId: req.mid, ...dailyArgs(req) });
    await exported(req, 'daily', d.range);
    return csv(reply, `daily-${req.mid}-${d.range.from}-${d.range.to}.csv`, dailyCsv(d, { withBank: true }));
  });
  route('GET', '/m/:mid/reports/monthly', scoped('reports.view', { schema: { params: idParam('mid'), querystring: qs(monthQ) } }),
    async (req) => ({ ok: true, ...(await reports.reportMonthly({ merchantId: req.mid, ...monthlyArgs(req) })) }));
  route('GET', '/m/:mid/reports/monthly.csv', scoped('reports.export', { schema: { params: idParam('mid'), querystring: qs(monthQ) } }), async (req, reply) => {
    const d = await reports.reportMonthly({ merchantId: req.mid, ...monthlyArgs(req) });
    await exported(req, 'monthly', d.range);
    return csv(reply, `monthly-${req.mid}-${d.month}.csv`, monthlyCsv(d));
  });
  const statementArgs = (req) => ({
    from: req.query.from, to: req.query.to, currency: req.query.currency, accountId: req.query.account_id, page: req.query.page, pageSize: req.query.page_size,
    withOrders: can(req.user, 'payments.view'), // the customer ref and request id are payment-request data (platform: the shops right)
    withFees: seesFees(req), // each payment's platform fee: the superadmin only
  });
  // single payments: the report right and the received-payments right
  route('GET', '/m/:mid/reports/statement', {
    preHandler: [session, merchantScope, needAll('reports.view', 'transactions.view')], schema: { params: idParam('mid'), querystring: qs(statementQ) },
  }, async (req) => {
    const { rows, ...d } = await reports.reportStatement({ merchantId: req.mid, ...statementArgs(req) });
    return { ok: true, ...d, data: rows, page: req.query.page, page_size: req.query.page_size };
  });
  route('GET', '/m/:mid/reports/statement.csv', {
    preHandler: [session, merchantScope, needAll('reports.export', 'transactions.view')], schema: { params: idParam('mid'), querystring: qs(statementQ) },
  }, async (req, reply) => {
    const body = await reports.statementCsv({ merchantId: req.mid, ...statementArgs(req) });
    const { from, to } = reports.range(req.query.from, req.query.to);
    await exported(req, 'statement', { from, to });
    return csv(reply, `statement-${req.mid}-${from}-${to}.csv`, body);
  });
  route('GET', '/m/:mid/reports/amounts', scoped('reports.view', { schema: { params: idParam('mid'), querystring: qs(amountsQ) } }),
    async (req) => ({ ok: true, ...(await reports.reportAmounts({ merchantId: req.mid, ...amountArgs(req) })) }));

  // platform (every shop, or a staff member's list; statement and amounts can narrow to one of them)
  const platformReports = (extra = {}) => ({ ...authed(needPlatform('platform.reports.view')), ...extra });
  const platformShop = (req) => {
    if (req.query.merchant_id != null) assertShop(req, req.query.merchant_id);
    return { shopId: req.query.merchant_id, shops: shopsOf(req) };
  };
  route('GET', '/global/reports/daily', platformReports({ schema: { querystring: qs(rangeQ) } }),
    async (req) => ({ ok: true, ...(await reports.reportDaily({ merchantId: null, shops: shopsOf(req), ...dailyArgs(req) })) }));
  route('GET', '/global/reports/daily.csv', platformReports({ schema: { querystring: qs(rangeQ) } }), async (req, reply) => {
    const d = await reports.reportDaily({ merchantId: null, shops: shopsOf(req), ...dailyArgs(req) });
    await exported(req, 'daily', d.range, true);
    return csv(reply, `daily-all-${d.range.from}-${d.range.to}.csv`, dailyCsv(d));
  });
  route('GET', '/global/reports/monthly', platformReports({ schema: { querystring: qs(monthQ) } }),
    async (req) => ({ ok: true, ...(await reports.reportMonthly({ merchantId: null, shops: shopsOf(req), ...monthlyArgs(req) })) }));
  route('GET', '/global/reports/monthly.csv', platformReports({ schema: { querystring: qs(monthQ) } }), async (req, reply) => {
    const d = await reports.reportMonthly({ merchantId: null, shops: shopsOf(req), ...monthlyArgs(req) });
    await exported(req, 'monthly', d.range, true);
    return csv(reply, `monthly-all-${d.month}.csv`, monthlyCsv(d));
  });
  route('GET', '/global/reports/statement', platformReports({ schema: { querystring: qs({ ...statementQ, ...shopFilter }) } }), async (req) => {
    const { rows, ...d } = await reports.reportStatement({ ...platformShop(req), ...statementArgs(req) });
    return { ok: true, ...d, data: rows, page: req.query.page, page_size: req.query.page_size };
  });
  route('GET', '/global/reports/statement.csv', platformReports({ schema: { querystring: qs({ ...statementQ, ...shopFilter }) } }), async (req, reply) => {
    const body = await reports.statementCsv({ ...platformShop(req), ...statementArgs(req), withShop: true });
    const { from, to } = reports.range(req.query.from, req.query.to);
    await exported(req, 'statement', { from, to }, true);
    return csv(reply, `statement-all-${from}-${to}.csv`, body);
  });
  route('GET', '/global/reports/amounts', platformReports({ schema: { querystring: qs({ ...amountsQ, ...shopFilter }) } }),
    async (req) => ({ ok: true, ...(await reports.reportAmounts({ ...platformShop(req), ...amountArgs(req) })) }));

  // ---------- platform fees: the superadmin only (its fee.* log rows and /fees requests are hidden from everyone else) ----------

  const rateValue = { type: ['string', 'number'], maxLength: 20 };
  // the rate every shop without its own pays
  route('PUT', '/fees/default', {
    ...authed(superadmin),
    schema: { body: { type: 'object', required: ['rate'], additionalProperties: false, properties: { rate: rateValue } } },
  }, async (req) => ({ ok: true, data: await merchants.setFeeDefault(req.body.rate, actor(req), req.ip) }));
  // a shop's own rate; null: back to the default
  route('PUT', '/fees/merchants/:id', {
    ...authed(superadmin),
    schema: {
      params: idParam('id'),
      body: { type: 'object', required: ['rate'], additionalProperties: false, properties: { rate: { type: ['string', 'number', 'null'], maxLength: 20 } } },
    },
  }, async (req) => ({ ok: true, data: await merchants.setFeeRate(req.params.id, req.body.rate, actor(req), req.ip) }));
  // fees for payments stored before fees existed, at each shop's rate now: what it would add (GET) and doing it (POST)
  const backfillProps = { from: day, to: day, merchant_id: { type: 'integer', minimum: 1 }, recalc: { type: 'boolean', default: false } };
  const backfillArgs = (src) => ({ from: src.from, to: src.to, merchantId: src.merchant_id ?? null, recalc: src.recalc === true });
  route('GET', '/fees/backfill', { ...authed(superadmin), schema: { querystring: { ...qs(backfillProps), required: ['from', 'to'] } } },
    async (req) => ({ ok: true, ...(await txAdmin.backfillFees(backfillArgs(req.query))) }));
  route('POST', '/fees/backfill', {
    ...authed(superadmin), schema: { body: { ...qs(backfillProps), required: ['from', 'to'] } },
  }, async (req) => {
    const r = await txAdmin.backfillFees({ ...backfillArgs(req.body), dryRun: false });
    await audit.record({
      actor: userActor(actor(req)), merchantId: r.merchant_id, action: 'fee.backfill', ip: req.ip,
      details: { ...r.range, recalc: r.recalc, updated: r.updated, currencies: r.currencies },
    });
    return { ok: true, ...r };
  });
  // the superadmin's own fee report in Telegram (FeeTelegram): link a private chat, send now, unlink
  const feeTelegram = deps.feeTelegram ?? null;
  const telegramReady = async () => {
    if (!feeTelegram || !(await feeTelegram.status()).ready) throw new ConsoleError(409, 'bot_off', 'บอท Telegram ยังไม่ทำงาน ตรวจ TG_BOT_TOKEN ที่ server');
  };
  route('GET', '/fees/telegram', authed(superadmin), async () => ({
    ok: true, data: feeTelegram ? await feeTelegram.status() : { linked: false, ready: false },
  }));
  route('POST', '/fees/telegram/link', authed(superadmin), async () => {
    await telegramReady();
    return { ok: true, data: await feeTelegram.createLink() };
  });
  route('POST', '/fees/telegram/test', authed(superadmin), async () => {
    await telegramReady();
    if (!(await feeTelegram.status()).linked) throw new ConsoleError(409, 'not_linked', 'ยังไม่ได้เชื่อม Telegram');
    try {
      await feeTelegram.sendNow();
    } catch (err) {
      throw new ConsoleError(409, 'telegram_failed', `ส่งข้อความ Telegram ไม่สำเร็จ: ${err.message}`);
    }
    return { ok: true };
  });
  route('POST', '/fees/telegram/unlink', authed(superadmin), async (req) => ({
    ok: true, data: feeTelegram ? await feeTelegram.unlink(actor(req)) : { linked: false },
  }));
  route('GET', '/fees/report', { ...authed(superadmin), schema: { querystring: qs(rangeQ) } },
    async (req) => ({ ok: true, ...(await reports.reportFees(rangeArgs(req))) }));
  const feesCsv = (d) => {
    const line = (r) => ({
      code: r.code, name: r.name, currency: d.currency, rate: r.code ? r.rate : '', source: r.code ? (r.fee_rate == null ? 'default' : 'this shop') : '',
      received_count: r.received.count, received_total: r.received.total, received_fee: r.received.fee,
      matched_count: r.matched.count, matched_fee: r.matched.fee, unmatched_count: r.unmatched.count, unmatched_fee: r.unmatched.fee, no_fee: r.no_fee_count,
    });
    return Reports.csv([...d.rows.map(line), line({ ...d.totals, code: '', name: 'all shops' })], [
      ['code', 'merchant code'], ['name', 'merchant'], ['currency', 'currency'], ['rate', 'fee % now'], ['source', 'rate set by'],
      ['received_count', 'received'], ['received_total', 'received amount'], ['received_fee', 'fees'],
      ['matched_count', 'matched'], ['matched_fee', 'matched fees'], ['unmatched_count', 'not matched'], ['unmatched_fee', 'not matched fees'],
      ['no_fee', 'payments without a fee'],
    ]);
  };
  route('GET', '/fees/report.csv', { ...authed(superadmin), schema: { querystring: qs(rangeQ) } }, async (req, reply) => {
    const d = await reports.reportFees(rangeArgs(req));
    await audit.record({ actor: userActor(actor(req)), action: 'fee.export', ip: req.ip, details: { report: 'fees', ...d.range, currency: d.currency } });
    return csv(reply, `fees-${d.currency}-${d.range.from}-${d.range.to}.csv`, feesCsv(d));
  });

  route('GET', '/m/:mid/daily', scoped('reports.view', { schema: { params: idParam('mid'), querystring: { type: 'object', additionalProperties: false, properties: { from: day, to: day } } } }),
    async (req) => ({ ok: true, ...(await reports.daily({ merchantId: req.mid, from: req.query.from, to: req.query.to })) }));

  route('GET', '/m/:mid/daily.csv', scoped('reports.export', { schema: { params: idParam('mid'), querystring: { type: 'object', additionalProperties: false, properties: { from: day, to: day } } } }),
    async (req, reply) => {
      const r = await reports.daily({ merchantId: req.mid, from: req.query.from, to: req.query.to });
      await audit.record({ actor: userActor(actor(req)), merchantId: req.mid, action: 'report.export', ip: req.ip, details: r.range });
      return csv(reply, `report-${req.mid}-${r.range.from}_${r.range.to}.csv`, Reports.csv(r.rows, [
        ['day', 'date'], ['account_label', 'account'], ['currency', 'currency'], ['count', 'payments'], ['total', 'total'],
        ['linked_count', 'linked to orders'], ['linked_total', 'linked total'],
      ]));
    });

  // accounts + Telegram
  route('GET', '/m/:mid/accounts', scoped('accounts.view', { schema: { params: idParam('mid') } }),
    async (req) => ({ ok: true, data: await merchants.listAccounts(req.mid) }));

  route('POST', '/m/:mid/accounts', scoped('accounts.manage', {
    bodyLimit: 8 * 1024 * 1024,
    schema: {
      params: idParam('mid'),
      body: { type: 'object', required: ['label'], properties: { label: { type: 'string' }, khqr: { type: 'string', maxLength: 2000 }, qr_image: { type: 'string', maxLength: 7_500_000 } } },
    },
  }), async (req, reply) => {
    let khqr = req.body.khqr;
    if (!khqr && req.body.qr_image) khqr = readQrImage(req.body.qr_image);
    if (!khqr) throw new ConsoleError(400, 'invalid_request', 'ต้องแนบรูป QR หรือวางข้อความ KHQR');
    return reply.code(201).send({ ok: true, data: await merchants.createAccount(req.mid, { label: req.body.label, khqr }, actor(req), req.ip) });
  });

  route('PATCH', '/m/:mid/accounts/:aid', scoped('accounts.manage', {
    bodyLimit: 8 * 1024 * 1024,
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, aid: { type: 'integer' } } },
      body: {
        type: 'object',
        properties: {
          label: { type: 'string' }, status: { type: 'string', enum: ['active', 'disabled'] }, tg_alerts: { type: 'boolean' },
          khqr: { type: 'string', maxLength: 2000 }, qr_image: { type: 'string', maxLength: 7_500_000 },
        },
      },
    },
  }), async (req) => {
    const { qr_image: image, ...changes } = req.body;
    if (!changes.khqr && image) changes.khqr = readQrImage(image);
    return { ok: true, data: await merchants.updateAccount(req.params.aid, req.mid, changes, actor(req), req.ip) };
  });

  route('POST', '/m/:mid/accounts/:aid/pairing-code', scoped('accounts.manage', {
    schema: { params: { type: 'object', properties: { mid: { type: 'integer' }, aid: { type: 'integer' } } } },
  }), async (req) => ({
    ok: true, ...(await merchants.createPairingCode(req.params.aid, req.mid, actor(req), req.ip)), bot_username: botInfo()?.username ?? null,
  }));

  route('POST', '/m/:mid/accounts/:aid/auto-group', scoped('accounts.manage', {
    schema: { params: { type: 'object', properties: { mid: { type: 'integer' }, aid: { type: 'integer' } } } },
  }), async (req) => {
    if (!groupCreator) throw new ConsoleError(409, 'auto_groups_off', 'ยังไม่ได้ตั้งบัญชี Telegram ของระบบ ใช้วิธีรหัสจับคู่แทน');
    const account = await merchants.accountRow(req.params.aid, req.mid);
    if (account.tg_chat_id != null) throw new ConsoleError(409, 'already_linked', 'บัญชีนี้ผูกกลุ่มแล้ว');
    const merchant = await merchants.getRow(req.mid);
    const group = await groupCreator.createGroup({
      title: `${merchant.name} · ${account.label} · ${bankName(account.bank)}`,
      about: `แจ้งเตือนเงินเข้า ${bankName(account.bank)} ของ ${account.khqr_name} (สร้างโดยระบบรับชำระเงิน)`,
      botUsername: botInfo()?.username,
    });
    await audit.record({ actor: userActor(actor(req)), merchantId: req.mid, action: 'account.auto_group', target: group.chatId, ip: req.ip });
    return { ok: true, data: await merchants.attachCreatedGroup(account.id, req.mid, group) };
  });

  route('POST', '/m/:mid/accounts/:aid/unlink', scoped('accounts.manage', {
    schema: { params: { type: 'object', properties: { mid: { type: 'integer' }, aid: { type: 'integer' } } } },
  }), async (req) => ({ ok: true, data: await merchants.unlinkChat(req.params.aid, req.mid, actor(req), req.ip) }));

  // API keys
  route('GET', '/m/:mid/api-keys', scoped('api_keys.manage', { schema: { params: idParam('mid') } }),
    async (req) => ({ ok: true, data: await apiKeys.list(req.mid) }));

  route('POST', '/m/:mid/api-keys', superScoped({
    schema: {
      params: idParam('mid'),
      body: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, ip_allowlist: { type: ['array', 'string'] } } },
    },
  }), async (req, reply) => {
    const r = await apiKeys.create(req.mid, req.body, actor(req), req.ip);
    return reply.code(201).send({ ok: true, data: r.key, secret: r.secret });
  });

  route('PATCH', '/m/:mid/api-keys/:kid', superScoped({
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, kid: { type: 'integer' } } },
      body: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' }, ip_allowlist: { type: ['array', 'string'] } } },
    },
  }), async (req) => ({ ok: true, data: await apiKeys.update(req.mid, req.params.kid, req.body, actor(req), req.ip) }));

  route('POST', '/m/:mid/api-keys/:kid/revoke', scoped('api_keys.manage', {
    schema: { params: { type: 'object', properties: { mid: { type: 'integer' }, kid: { type: 'integer' } } } },
  }), async (req) => {
    await apiKeys.revoke(req.mid, req.params.kid, actor(req), req.ip);
    return { ok: true };
  });

  // webhook
  route('GET', '/m/:mid/webhook', scoped('webhooks.manage', { schema: { params: idParam('mid') } }), async (req) => {
    const m = await merchants.get(req.mid);
    return { ok: true, data: { url: m.webhook_url, secret_set: m.webhook_secret_set } };
  });

  route('PUT', '/m/:mid/webhook', superScoped({
    schema: { params: idParam('mid'), body: { type: 'object', properties: { url: { type: ['string', 'null'], maxLength: 500 } } } },
  }), async (req) => {
    const m = await merchants.setWebhook(req.mid, req.body.url, actor(req), req.ip);
    return { ok: true, data: { url: m.webhook_url, secret_set: m.webhook_secret_set } };
  });

  route('POST', '/m/:mid/webhook/rotate', superScoped({ schema: { params: idParam('mid') } }),
    async (req) => ({ ok: true, secret: await merchants.rotateWebhookSecret(req.mid, actor(req), req.ip) }));

  route('POST', '/m/:mid/webhook/test', scoped('webhooks.manage', { schema: { params: idParam('mid') } }),
    async (req) => ({ ok: true, data: await webhook.sendTest(req.mid) }));

  // staff
  route('GET', '/m/:mid/users', scoped('users.view', { schema: { params: idParam('mid') } }),
    async (req) => ({ ok: true, data: await users.listUsers(req.mid) }));

  // the platform's people who see this shop, why, and what they can do there (the superadmin's check)
  route('GET', '/m/:mid/access', superScoped({ schema: { params: idParam('mid') } }), async (req) => ({
    ok: true, data: await users.whoSeesShop(await merchants.getRow(req.mid)),
  }));

  route('POST', '/m/:mid/users', scoped('users.manage', {
    schema: {
      params: idParam('mid'),
      body: {
        type: 'object',
        required: ['email', 'name', 'role'],
        additionalProperties: false, // the shop comes from the URL only
        properties: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, permissions: { type: 'array', items: { type: 'string' } } },
      },
    },
  }), async (req, reply) => {
    const r = await users.createUser({ ...req.body, merchantId: req.mid }, actor(req), req.ip);
    return reply.code(201).send({ ok: true, data: r.user, temporary_password: r.temporaryPassword });
  });

  route('PATCH', '/m/:mid/users/:uid', scoped('users.manage', {
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, uid: { type: 'integer' } } },
      body: {
        type: 'object',
        properties: {
          name: { type: 'string' }, email: { type: 'string', maxLength: 254 }, role: { type: 'string' },
          permissions: { type: 'array', items: { type: 'string' } }, status: { type: 'string', enum: ['active', 'disabled'] },
        },
      },
    },
  }), async (req) => {
    const target = await users.getById(req.params.uid);
    if (!target || target.merchant_id !== req.mid) throw new ConsoleError(404, 'not_found', 'ไม่พบผู้ใช้');
    return { ok: true, data: await users.updateUser(req.params.uid, req.body, actor(req), req.ip) };
  });

  route('POST', '/m/:mid/users/:uid/reset-password', scoped('users.manage', {
    schema: { params: { type: 'object', properties: { mid: { type: 'integer' }, uid: { type: 'integer' } } } },
  }), async (req) => {
    const target = await users.getById(req.params.uid);
    if (!target || target.merchant_id !== req.mid) throw new ConsoleError(404, 'not_found', 'ไม่พบผู้ใช้');
    return { ok: true, temporary_password: await users.resetPassword(req.params.uid, actor(req), req.ip) };
  });

  route('POST', '/m/:mid/users/:uid/reset-2fa', scoped('users.manage', {
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, uid: { type: 'integer' } } },
      body: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', maxLength: 500 } } },
    },
  }), async (req) => {
    const target = await users.getById(req.params.uid);
    if (!target || target.merchant_id !== req.mid) throw new ConsoleError(404, 'not_found', 'ไม่พบผู้ใช้');
    await users.resetTotp(req.params.uid, actor(req), { reason: req.body?.reason?.trim() || null });
    return { ok: true };
  });

  // manual link (platform staff only: merchants can only create payment requests via the API)
  // ---------- payment corrections (reason required, logged with old and new values) ----------

  route('POST', '/m/:mid/payments/match', scoped('payments.manage', {
    schema: {
      params: idParam('mid'),
      body: {
        type: 'object',
        required: ['order_ref', 'trx_id', 'reason'],
        properties: { order_ref: { type: 'string', maxLength: 100 }, trx_id: { type: 'string', maxLength: 40 }, force: { type: 'boolean', default: false }, reason: reasonField },
      },
    },
  }), async (req) => {
    const why = reasonOf(req);
    const orderRef = req.body.order_ref.trim();
    const before = await intents.getByOrderRef(req.mid, orderRef).catch(() => null);
    const intent = await intents.manualMatch(req.mid, orderRef, req.body.trx_id.trim(), { force: req.body.force });
    await audit.record({
      actor: userActor(actor(req)), merchantId: req.mid, action: 'payment.link', target: intent.order_ref, ip: req.ip, reason: why,
      changes: { status: [before?.status ?? null, intent.status], trx_id: [before?.trx_id ?? null, intent.trx_id] },
      details: { trx_id: req.body.trx_id, force: req.body.force },
    });
    return { ok: true, data: intent };
  });

  route('POST', '/m/:mid/payments/:pid/cancel', scoped('payments.manage', {
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, pid: publicIdParam } },
      body: { type: 'object', required: ['reason'], properties: { reason: reasonField } },
    },
  }), async (req) => {
    const why = reasonOf(req);
    const found = await intents.getByPublicId(req.mid, req.params.pid);
    if (!found) throw new ConsoleError(404, 'not_found', 'ไม่พบคำขอชำระเงิน');
    const intent = await intents.cancel(req.mid, found.order_ref);
    await audit.record({
      actor: userActor(actor(req)), merchantId: req.mid, action: 'payment.cancel', target: intent.order_ref, ip: req.ip, reason: why,
      changes: diffChanges({ status: found.status }, { status: intent.status }, ['status']),
    });
    return { ok: true, data: intent };
  });

  route('POST', '/m/:mid/transactions/:trx/unlink', scoped('payments.manage', {
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, trx: trxParam } },
      body: { type: 'object', required: ['reason'], properties: { reason: reasonField } },
    },
  }), async (req) => {
    const why = reasonOf(req);
    const { intent, before } = await intents.unlink(req.mid, req.params.trx);
    webhook?.kick();
    await audit.record({
      actor: userActor(actor(req)), merchantId: req.mid, action: 'payment.unlink', target: intent.order_ref, ip: req.ip, reason: why,
      changes: diffChanges(before, { status: intent.status, trx_id: null, matched_by: null }, ['status', 'trx_id', 'matched_by']),
      details: { trx_id: req.params.trx },
    });
    return { ok: true, data: intent };
  });

  route('POST', '/m/:mid/transactions/:trx/review', scoped('payments.manage', {
    schema: {
      params: { type: 'object', properties: { mid: { type: 'integer' }, trx: trxParam } },
      body: { type: 'object', required: ['reason'], properties: { reason: reasonField } },
    },
  }), async (req) => {
    const why = reasonOf(req);
    const r = await txAdmin.review(req.mid, req.params.trx, req.user.id, why);
    await audit.record({
      actor: userActor(actor(req)), merchantId: req.mid, action: 'transaction.reviewed', target: req.params.trx, ip: req.ip,
      reason: why, details: { flag: r.review_flag },
    });
    return { ok: true, data: r };
  });

  route('POST', '/transactions/:trx/move', {
    ...authed(needPlatform('platform.unrouted.edit'), everyShop),
    schema: {
      params: { type: 'object', properties: { trx: trxParam } },
      body: {
        type: 'object',
        required: ['merchant_id', 'account_id', 'reason'],
        properties: { merchant_id: { type: 'integer', minimum: 1 }, account_id: { type: 'integer', minimum: 1 }, reason: reasonField },
      },
    },
  }, async (req) => {
    const why = reasonOf(req);
    const r = await txAdmin.move(req.params.trx, {
      merchantId: req.body.merchant_id,
      accountId: req.body.account_id,
      onlyUnrouted: !can(req.user, 'platform.shops.edit'), // the unrouted right alone never takes a payment from a shop
    });
    const entry = {
      actor: userActor(actor(req)), action: 'transaction.moved', target: req.params.trx, ip: req.ip,
      reason: why, changes: diffChanges(r.before, r.after, ['merchant_id', 'account_id']),
    };
    await audit.record({ ...entry, merchantId: req.body.merchant_id });
    // the shop the payment left sees why it disappeared from its list and reports
    if (r.before.merchant_id != null && r.before.merchant_id !== r.after.merchant_id) {
      await audit.record({ ...entry, merchantId: r.before.merchant_id });
    }
    return { ok: true, data: r.after };
  });

  // ---------- the superadmin's shop tools: moving a bank account, deleting a shop, their backups ----------

  const tools = () => {
    if (!shopAdmin) throw new ConsoleError(409, 'tools_off', 'เครื่องมือนี้ยังไม่เปิดใช้');
    return shopAdmin;
  };
  route('GET', '/accounts/:aid/move-preview', {
    ...authed(superadmin),
    schema: { params: idParam('aid'), querystring: qs({ merchant_id: { type: 'integer', minimum: 1 } }) },
  }, async (req) => ({ ok: true, data: await tools().movePreview(req.params.aid, req.query.merchant_id ?? null) }));
  route('POST', '/accounts/:aid/move', {
    ...authed(superadmin),
    schema: {
      params: idParam('aid'),
      body: { type: 'object', required: ['merchant_id', 'reason'], additionalProperties: false, properties: { merchant_id: { type: 'integer', minimum: 1 }, reason: reasonField } },
    },
  }, async (req) => ({ ok: true, data: await tools().moveAccount(req.params.aid, req.body.merchant_id, { reason: req.body.reason }, actor(req), req.ip) }));

  route('GET', '/merchants/:id/delete-preview', { ...authed(superadmin), schema: { params: idParam('id') } },
    async (req) => ({ ok: true, data: await tools().deletePreview(req.params.id) }));
  route('POST', '/merchants/:id/delete', {
    ...authed(superadmin),
    schema: {
      params: idParam('id'),
      body: { type: 'object', required: ['code', 'reason'], additionalProperties: false, properties: { code: { type: 'string', maxLength: 40 }, reason: reasonField } },
    },
  }, async (req) => {
    const r = await tools().deleteShop(req.params.id, { code: req.body.code, reason: req.body.reason }, actor(req), req.ip);
    return { ok: true, data: r };
  });

  route('GET', '/backups', authed(superadmin), async () => ({ ok: true, data: await tools().listBackups() }));
  route('GET', '/backups/:name', {
    ...authed(superadmin),
    schema: { params: { type: 'object', properties: { name: { type: 'string', maxLength: 120 } } } },
  }, async (req, reply) => {
    const file = tools().backupFile(req.params.name);
    if (!file || !(await stat(file).then((st) => st.isFile(), () => false))) throw new ConsoleError(404, 'not_found', 'ไม่พบไฟล์');
    await audit.record({ actor: userActor(actor(req)), merchantId: null, action: 'backup.download', target: req.params.name, ip: req.ip });
    return reply.type('application/json').header('content-disposition', `attachment; filename="${req.params.name}"`).send(createReadStream(file));
  });

  // ---------- logs ----------
  if (deps.requestLog) {
    registerLogRoutes(
      { route, authed, superadmin, needPlatform, session, merchantScope, needAny, csv, actor, idParam, shopsOf, assertShop, everyShop },
      { audit, requestLog: deps.requestLog, users },
    );
  }
}
