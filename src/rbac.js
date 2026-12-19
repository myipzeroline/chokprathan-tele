/** Roles and permissions. The superadmin has every permission plus the platform-only ones. */

export const MERCHANT_PERMISSIONS = {
  'overview.view': 'ดูภาพรวม',
  'transactions.view': 'ดูรายการเงินเข้า',
  'transactions.export': 'ส่งออกรายการเงินเข้า (CSV)',
  'payments.view': 'ดูคำขอชำระเงิน',
  'reports.view': 'ดูรายงาน',
  'reports.export': 'ส่งออกรายงาน (CSV)',
  'accounts.view': 'ดูบัญชีธนาคาร',
  'accounts.manage': 'เพิ่ม/แก้ไขบัญชีธนาคารและกลุ่ม Telegram',
  'api_keys.manage': 'ดูและยกเลิก API key',
  'webhooks.manage': 'ดู webhook และส่งทดสอบ',
  'users.view': 'ดูพนักงาน',
  'users.manage': 'เพิ่ม/แก้ไขพนักงาน',
  'audit.view': 'ดูประวัติการใช้งาน',
  'merchant.manage': 'แก้ไขข้อมูลร้าน',
  'payments.manage': 'ยกเลิกคำขอ ผูก/ยกเลิกผูกเงินกับ order และปิดรายการที่ต้องตรวจ',
  'api_logs.view': 'ดู log การเรียก API และ webhook',
};

const ALL = Object.keys(MERCHANT_PERMISSIONS);

export const ROLES = {
  owner: { label: 'เจ้าของร้าน', permissions: ALL },
  manager: {
    label: 'ผู้จัดการ',
    permissions: ['overview.view', 'transactions.view', 'transactions.export', 'payments.view', 'reports.view',
      'reports.export', 'accounts.view', 'users.view', 'audit.view', 'payments.manage', 'api_logs.view'],
  },
  developer: {
    label: 'นักพัฒนา',
    permissions: ['overview.view', 'payments.view', 'accounts.view', 'api_keys.manage', 'webhooks.manage', 'api_logs.view'],
  },
  viewer: { label: 'ดูอย่างเดียว', permissions: ['overview.view', 'transactions.view', 'payments.view', 'reports.view'] },
  custom: { label: 'กำหนดเอง', permissions: [] },
};

// ---------- platform staff (the superadmin's team) ----------

/** Per-menu rights of platform staff: ".view" sees the menu, ".edit" may change things there (implies view). */
export const PLATFORM_PERMISSIONS = {
  'platform.overview.view': 'ภาพรวมทั้งระบบ',
  'platform.reports.view': 'รายงานรวมทุกร้าน',
  'platform.merchants.view': 'ร้านค้า: ดู',
  'platform.merchants.edit': 'ร้านค้า: เพิ่ม ระงับ แก้ชื่อ เพิ่มเจ้าของร้าน',
  'platform.shops.view': 'ข้อมูลในร้าน: ดู',
  'platform.shops.edit': 'ข้อมูลในร้าน: แก้ไขได้ทุกอย่าง',
  'platform.users.view': 'ผู้ใช้ทั้งหมด: ดู',
  'platform.users.edit': 'ผู้ใช้ทั้งหมด: เพิ่ม แก้ไข รีเซ็ต ปิดบัญชีพนักงานร้าน',
  'platform.unrouted.view': 'เงินเข้าที่ยังไม่ระบุร้าน: ดู',
  'platform.unrouted.edit': 'เงินเข้าที่ยังไม่ระบุร้าน: ย้ายไปร้าน',
  'platform.logs.view': 'บันทึก (log)',
  'platform.system.view': 'สถานะระบบ',
};
const PLATFORM_ALL = Object.keys(PLATFORM_PERMISSIONS);

/** Rows of the permission table in the console, in menu order. */
export const PLATFORM_MENUS = [
  { key: 'overview', label: 'ภาพรวมทั้งระบบ', view: 'platform.overview.view', edit: null },
  { key: 'reports', label: 'รายงานรวมทุกร้าน', view: 'platform.reports.view', edit: null },
  { key: 'merchants', label: 'ร้านค้า', view: 'platform.merchants.view', edit: 'platform.merchants.edit' },
  { key: 'shops', label: 'ข้อมูลในร้าน (เปิดร้านใดก็ได้)', view: 'platform.shops.view', edit: 'platform.shops.edit' },
  { key: 'users', label: 'ผู้ใช้ทั้งหมด', view: 'platform.users.view', edit: 'platform.users.edit' },
  { key: 'unrouted', label: 'เงินเข้าที่ยังไม่ระบุร้าน', view: 'platform.unrouted.view', edit: 'platform.unrouted.edit' },
  { key: 'logs', label: 'บันทึก (log)', view: 'platform.logs.view', edit: null },
  { key: 'system', label: 'สถานะระบบ', view: 'platform.system.view', edit: null },
];

/** Adds the ".view" every ".edit" implies; drops unknown keys. */
export function expandPlatform(list) {
  const out = new Set();
  for (const key of list ?? []) {
    if (!PLATFORM_ALL.includes(key)) continue;
    out.add(key);
    if (key.endsWith('.edit')) out.add(key.replace(/\.edit$/, '.view'));
  }
  return PLATFORM_ALL.filter((k) => out.has(k));
}

export const PLATFORM_ROLES = {
  platform_admin: { label: 'ผู้ดูแลระบบ', permissions: PLATFORM_ALL },
  platform_support: {
    label: 'ฝ่ายช่วยเหลือร้านค้า',
    permissions: expandPlatform(['platform.overview.view', 'platform.merchants.view', 'platform.shops.edit', 'platform.users.edit',
      'platform.unrouted.edit', 'platform.logs.view']),
  },
  platform_finance: {
    label: 'ฝ่ายบัญชี',
    permissions: ['platform.overview.view', 'platform.reports.view', 'platform.merchants.view', 'platform.shops.view', 'platform.logs.view'],
  },
  platform_custom: { label: 'กำหนดเอง', permissions: [] },
};

/** Platform rights that open a shop's pages (inside it: what platformPermissionsOf derives from them). */
export const SHOP_ACCESS_PERMISSIONS = ['platform.shops.view', 'platform.shops.edit', 'platform.users.view', 'platform.users.edit'];

/** What "see a shop's pages" means in shop permissions: everything read-only, exports included. */
export const SHOP_VIEW_PERMISSIONS = [
  'overview.view', 'transactions.view', 'transactions.export', 'payments.view', 'reports.view', 'reports.export',
  'accounts.view', 'users.view', 'audit.view', 'api_logs.view',
];

/** A role name of the table itself, never an inherited property such as 'constructor' or 'toString'. */
const hasRole = (table, role) => typeof role === 'string' && Object.hasOwn(table, role);

export const isPlatformUser = (user) => Boolean(user) && !user.is_superadmin && user.merchant_id == null && hasRole(PLATFORM_ROLES, user.role);
export const isPlatformSide = (user) => Boolean(user) && (Boolean(user.is_superadmin) || isPlatformUser(user));

function parseList(json) {
  try {
    const list = JSON.parse(json || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// ---------- which shops platform staff see ----------

/**
 * Platform rights about every shop at once (money no shop owns yet, the bot all shops share): staff limited to some
 * shops never hold them, whatever their role says.
 */
export const ALL_SHOPS_PERMISSIONS = ['platform.unrouted.view', 'platform.unrouted.edit', 'platform.system.view'];

const isId = (id) => Number.isSafeInteger(id) && id > 0;

/** A stored JSON list of ids (users.merchant_ids, users.group_ids): null when not set; what cannot be read gives []. */
export function idList(json) {
  return json == null ? null : parseList(json).filter(isId);
}

/** Platform staff the superadmin limited to some shops: a shop list, groups, or both. */
export const isLimitedStaff = (user) => isPlatformUser(user) && (user.merchant_ids != null || user.group_ids != null);

/**
 * The shops a platform staff member may see: null = every shop, including ones added later (the superadmin; staff
 * without a list or groups), else the shops the superadmin chose (users.merchant_ids) and those of their groups
 * (users.group_ids, looked up when the session is checked: user.group_shop_ids). Without that lookup only the
 * explicit list counts, and a list that cannot be read opens no shop: never more than chosen.
 */
export function staffShopIds(user) {
  if (!isLimitedStaff(user)) return null;
  const ids = new Set([...idList(user.merchant_ids) ?? [], ...(user.group_shop_ids ?? []).filter(isId)]);
  return [...ids].sort((a, b) => a - b);
}

/** Whether a user may see anything of this shop: every page, report, export and log row of it. */
export function seesShop(user, merchantId) {
  if (!user) return false;
  if (user.is_superadmin) return true;
  if (isPlatformUser(user)) {
    const ids = staffShopIds(user);
    return ids == null || ids.includes(Number(merchantId));
  }
  return user.merchant_id != null && Number(user.merchant_id) === Number(merchantId);
}

function platformPermissionsOf(user) {
  const keys = user.role === 'platform_custom' ? expandPlatform(parseList(user.permissions)) : PLATFORM_ROLES[user.role].permissions;
  const out = new Set(keys);
  if (isLimitedStaff(user)) for (const p of ALL_SHOPS_PERMISSIONS) out.delete(p);
  // shop rights that follow from the platform rights, so every shop page and route works unchanged
  if (out.has('platform.shops.edit')) for (const p of ALL) out.add(p);
  else if (out.has('platform.shops.view')) for (const p of SHOP_VIEW_PERMISSIONS) out.add(p);
  if (out.has('platform.users.view')) out.add('users.view');
  if (out.has('platform.users.edit')) {
    out.add('users.view');
    out.add('users.manage');
  }
  return out;
}

export function permissionsOf(user) {
  if (!user) return new Set();
  if (user.is_superadmin) return new Set([...ALL, ...PLATFORM_ALL]);
  if (isPlatformUser(user)) return platformPermissionsOf(user);
  if (user.role === 'custom') return new Set(parseList(user.permissions).filter((p) => ALL.includes(p)));
  return new Set(hasRole(ROLES, user.role) ? ROLES[user.role].permissions : []);
}

/** Owner-level actions in a shop: the superadmin, the shop's owners, staff allowed to change everything in shops. */
export const isOwnerLike = (user) => Boolean(user?.is_superadmin) || user?.role === 'owner' || permissionsOf(user).has('platform.shops.edit');

/** Platform staff role + permissions from a request; throws invalid_role on anything else. */
export function resolvePlatformRole(role, permissions) {
  if (!hasRole(PLATFORM_ROLES, role)) throw Object.assign(new Error(`unknown platform role ${role}`), { statusCode: 400, code: 'invalid_role' });
  if (role !== 'platform_custom') return { role, permissions: null };
  const list = expandPlatform(permissions);
  if (!list.length) throw Object.assign(new Error('a custom role needs at least one permission'), { statusCode: 400, code: 'invalid_role' });
  return { role, permissions: JSON.stringify(list) };
}

export const can = (user, permission) => permissionsOf(user).has(permission);

/** Normalises a role + permission request; throws on anything not allowed. */
export function resolveRole(role, permissions) {
  if (!hasRole(ROLES, role)) throw Object.assign(new Error(`unknown role ${role}`), { statusCode: 400, code: 'invalid_role' });
  if (role !== 'custom') return { role, permissions: null };
  const list = [...new Set((permissions ?? []).filter((p) => ALL.includes(p)))];
  if (!list.length) throw Object.assign(new Error('custom role needs at least one permission'), { statusCode: 400, code: 'invalid_role' });
  return { role, permissions: JSON.stringify(list) };
}

/** A user may only hand out permissions they hold themselves (owners can create anyone in their shop). */
export function canAssign(actor, role, permissionsJson) {
  if (actor.is_superadmin) return true;
  const mine = permissionsOf(actor);
  if (!mine.has('users.manage')) return false;
  if (role === 'owner' && !isOwnerLike(actor)) return false;
  if (role !== 'custom' && !hasRole(ROLES, role)) return false;
  const wanted = role === 'custom' ? JSON.parse(permissionsJson) : ROLES[role].permissions;
  return wanted.every((p) => mine.has(p));
}
