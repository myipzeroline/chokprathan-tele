/** Roles and permissions. The superadmin has every permission plus the platform-only ones. */

export const MERCHANT_PERMISSIONS = {
  'overview.view': 'ดูภาพรวม',
  'transactions.view': 'ดูรายการเงินเข้า',
  'transactions.export': 'ส่งออกรายการเงินเข้า (CSV)',
  'payments.view': 'ดูคำขอชำระเงิน',
  'reports.view': 'ดูรายงาน',
  'reports.export': 'ส่งออกรายงาน (CSV)',
  'accounts.view': 'ดูบัญชี ABA',
  'accounts.manage': 'เพิ่ม/แก้ไขบัญชี ABA และกลุ่ม Telegram',
  'api_keys.manage': 'จัดการ API key',
  'webhooks.manage': 'ตั้งค่า webhook',
  'users.view': 'ดูพนักงาน',
  'users.manage': 'เพิ่ม/แก้ไขพนักงาน',
  'audit.view': 'ดูประวัติการใช้งาน',
};

const ALL = Object.keys(MERCHANT_PERMISSIONS);

export const ROLES = {
  owner: { label: 'เจ้าของร้าน', permissions: ALL },
  manager: {
    label: 'ผู้จัดการ',
    permissions: ['overview.view', 'transactions.view', 'transactions.export', 'payments.view', 'reports.view',
      'reports.export', 'accounts.view', 'users.view', 'audit.view'],
  },
  developer: {
    label: 'นักพัฒนา',
    permissions: ['overview.view', 'payments.view', 'accounts.view', 'api_keys.manage', 'webhooks.manage'],
  },
  viewer: { label: 'ดูอย่างเดียว', permissions: ['overview.view', 'transactions.view', 'payments.view', 'reports.view'] },
  custom: { label: 'กำหนดเอง', permissions: [] },
};

/** Platform-level abilities that are never given to merchant users. */
export const PLATFORM_PERMISSIONS = ['merchants.manage', 'payments.link', 'system.view', 'audit.global'];

export function permissionsOf(user) {
  if (!user) return new Set();
  if (user.is_superadmin) return new Set([...ALL, ...PLATFORM_PERMISSIONS]);
  if (user.role === 'custom') {
    let list = [];
    try {
      list = JSON.parse(user.permissions || '[]');
    } catch {
      list = [];
    }
    return new Set(list.filter((p) => ALL.includes(p)));
  }
  return new Set(ROLES[user.role]?.permissions ?? []);
}

export const can = (user, permission) => permissionsOf(user).has(permission);

/** Normalises a role + permission request; throws on anything not allowed. */
export function resolveRole(role, permissions) {
  if (!ROLES[role]) throw Object.assign(new Error(`unknown role ${role}`), { statusCode: 400, code: 'invalid_role' });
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
  if (role === 'owner' && actor.role !== 'owner') return false;
  const wanted = role === 'custom' ? JSON.parse(permissionsJson) : ROLES[role].permissions;
  return wanted.every((p) => mine.has(p));
}
