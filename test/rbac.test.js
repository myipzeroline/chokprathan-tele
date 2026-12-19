// Permission model: platform staff presets, edit-implies-view, shop rights derived from platform rights,
// and who may hand out which role. Pure, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLATFORM_PERMISSIONS, PLATFORM_ROLES, PLATFORM_MENUS, permissionsOf, resolvePlatformRole, canAssign, isPlatformUser,
  isPlatformSide, isOwnerLike, resolveRole, staffShopIds, seesShop, isLimitedStaff,
} from '../src/rbac.js';

const staff = (role, permissions = null) => ({ role, merchant_id: null, is_superadmin: 0, permissions });

test('presets grant exactly their menus, edit implies view', () => {
  const support = permissionsOf(staff('platform_support'));
  assert.ok(support.has('platform.shops.view') && support.has('platform.unrouted.view'), 'implied views');
  assert.ok(!support.has('platform.reports.view') && !support.has('platform.system.view'));
  const admin = permissionsOf(staff('platform_admin'));
  for (const key of Object.keys(PLATFORM_PERMISSIONS)) assert.ok(admin.has(key), key);
  assert.equal(Object.keys(PLATFORM_PERMISSIONS).length, 12);
  const finance = permissionsOf(staff('platform_finance'));
  assert.ok(finance.has('platform.reports.view'));
  assert.ok(!finance.has('platform.merchants.edit'));
  assert.deepEqual(Object.keys(PLATFORM_ROLES), ['platform_admin', 'platform_support', 'platform_finance', 'platform_custom']);
  assert.deepEqual(PLATFORM_MENUS.map((m) => m.key), ['overview', 'reports', 'merchants', 'shops', 'users', 'unrouted', 'logs', 'system']);
});

test('staff get shop permissions from their platform rights', () => {
  const finance = permissionsOf(staff('platform_finance'));
  assert.ok(finance.has('transactions.export'));
  assert.ok(!finance.has('payments.manage'));
  const support = permissionsOf(staff('platform_support'));
  for (const p of ['payments.manage', 'merchant.manage', 'users.manage']) assert.ok(support.has(p), p);
  const usersOnly = permissionsOf(staff('platform_custom', '["platform.users.edit"]'));
  assert.ok(usersOnly.has('users.manage') && usersOnly.has('users.view'));
  assert.ok(!usersOnly.has('transactions.view'));
});

test('custom roles keep only valid keys and need at least one', () => {
  assert.deepEqual(resolvePlatformRole('platform_custom', ['platform.logs.view', 'bogus']), {
    role: 'platform_custom', permissions: '["platform.logs.view"]',
  });
  assert.deepEqual(JSON.parse(resolvePlatformRole('platform_custom', ['platform.users.edit']).permissions),
    ['platform.users.view', 'platform.users.edit'], 'canonical table order');
  assert.throws(() => resolvePlatformRole('platform_custom', ['bogus']), (err) => err.code === 'invalid_role');
  assert.throws(() => resolvePlatformRole('superadmin', []), (err) => err.code === 'invalid_role');
  assert.deepEqual(resolvePlatformRole('platform_finance', ['ignored']), { role: 'platform_finance', permissions: null });
});

test('staff with users.edit only cannot hand out owner or rights they lack', () => {
  const actor = staff('platform_custom', '["platform.users.edit"]');
  assert.equal(canAssign(actor, 'viewer', null), false, 'viewer needs transactions.view');
  assert.equal(canAssign(actor, 'custom', '["users.view"]'), true);
  assert.equal(canAssign(actor, 'owner', null), false);
  const support = staff('platform_support');
  assert.equal(canAssign(support, 'owner', null), true);
  assert.equal(isOwnerLike(support), true);
  assert.equal(isOwnerLike(actor), false);
});

test('who counts as platform staff', () => {
  assert.equal(isPlatformUser(staff('platform_finance')), true);
  assert.equal(isPlatformUser({ is_superadmin: 1, merchant_id: null, role: 'owner' }), false);
  assert.equal(isPlatformUser({ is_superadmin: 0, merchant_id: 4, role: 'owner' }), false);
  assert.equal(isPlatformUser({ is_superadmin: 0, merchant_id: null, role: 'owner' }), false);
  assert.equal(isPlatformSide({ is_superadmin: 1, merchant_id: null, role: 'owner' }), true);
  assert.equal(isPlatformSide(staff('platform_custom', '["platform.logs.view"]')), true);
  assert.equal(isPlatformSide({ is_superadmin: 0, merchant_id: 4, role: 'owner' }), false);
});

test('built-in object names are not roles', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => resolveRole(name, null), (err) => err.code === 'invalid_role', name);
    assert.throws(() => resolvePlatformRole(name, ['platform.logs.view']), (err) => err.code === 'invalid_role', name);
    assert.equal(isPlatformUser(staff(name)), false, name);
    assert.equal(permissionsOf({ role: name, merchant_id: 3, is_superadmin: 0 }).size, 0, name);
    assert.equal(canAssign({ role: 'owner', merchant_id: 3, is_superadmin: 0 }, name, null), false, name);
  }
});

test('a staff member with a shop list sees those shops only; a broken list opens none', () => {
  const every = staff('platform_admin');
  const listed = { ...staff('platform_admin'), merchant_ids: '[3,7]' };
  assert.equal(staffShopIds(every), null);
  assert.deepEqual(staffShopIds(listed), [3, 7]);
  assert.equal(seesShop(every, 4), true);
  assert.equal(seesShop(listed, 3), true);
  assert.equal(seesShop(listed, 7), true);
  assert.equal(seesShop(listed, 4), false);
  // what cannot be read as shop ids never widens the list
  assert.deepEqual(staffShopIds({ ...staff('platform_admin'), merchant_ids: 'not json' }), []);
  assert.deepEqual(staffShopIds({ ...staff('platform_admin'), merchant_ids: '{"3":true}' }), []);
  assert.deepEqual(staffShopIds({ ...staff('platform_admin'), merchant_ids: '[3,"7",-1,2.5,0]' }), [3]);
  assert.equal(seesShop({ ...staff('platform_admin'), merchant_ids: 'not json' }, 3), false);
  // the superadmin always sees every shop, a shop's own user only that shop, whatever the column holds
  const root = { is_superadmin: 1, merchant_id: null, role: null, merchant_ids: '[3]' };
  assert.equal(staffShopIds(root), null);
  assert.equal(seesShop(root, 4), true);
  const owner = { is_superadmin: 0, merchant_id: 5, role: 'owner', merchant_ids: '[3]' };
  assert.equal(seesShop(owner, 5), true);
  assert.equal(seesShop(owner, 3), false);
  assert.equal(seesShop(null, 3), false);
});

test('a shop list takes away the menus about every shop and keeps the rest', () => {
  const listed = permissionsOf({ ...staff('platform_admin'), merchant_ids: '[3]' });
  for (const k of ['platform.unrouted.view', 'platform.unrouted.edit', 'platform.system.view']) assert.equal(listed.has(k), false, k);
  for (const k of ['platform.overview.view', 'platform.reports.view', 'platform.merchants.edit', 'platform.shops.edit', 'platform.users.edit',
    'platform.logs.view', 'payments.manage']) assert.equal(listed.has(k), true, k);
  const every = permissionsOf(staff('platform_admin'));
  assert.equal(every.has('platform.unrouted.edit') && every.has('platform.system.view'), true, 'without a list nothing changes');
});

test("a group's shops add to a staff member's list; groups alone limit too", () => {
  const both = { ...staff('platform_admin'), merchant_ids: '[3]', group_ids: '[9]', group_shop_ids: [5, 3] };
  assert.deepEqual(staffShopIds(both), [3, 5]);
  assert.equal(isLimitedStaff(both), true);
  assert.equal(seesShop(both, 5), true);
  // the group's shops not looked up (a user object straight from the table): its explicit list only, never more
  const groupsOnly = { ...staff('platform_admin'), merchant_ids: null, group_ids: '[9]' };
  assert.deepEqual(staffShopIds(groupsOnly), []);
  assert.equal(isLimitedStaff(groupsOnly), true);
  assert.equal(permissionsOf(groupsOnly).has('platform.system.view'), false);
  assert.equal(isLimitedStaff(staff('platform_admin')), false);
  assert.equal(isLimitedStaff({ is_superadmin: 1, merchant_id: null, role: null, group_ids: '[9]' }), false);
});
