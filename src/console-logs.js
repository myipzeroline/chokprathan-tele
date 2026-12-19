import { can, isPlatformSide } from './rbac.js';
import { Reports } from './reports.js';
import { userActor } from './audit.js';

const day = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const common = {
  actor_type: { type: 'string', enum: ['user', 'api_key', 'system'] },
  actor_id: { type: 'integer', minimum: 1 },
  from: day,
  to: day,
  q: { type: 'string', maxLength: 100 },
  before_id: { type: 'integer', minimum: 1 },
  limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
};
const changeProps = { ...common, action: { type: 'string', maxLength: 60 } };
const requestProps = {
  ...common,
  kind: { type: 'string', enum: ['console', 'api', 'pay', 'public', 'webhook_out'] },
  status: { type: 'string', enum: ['ok', 'rejected', 'error'] },
  background: { type: 'boolean', default: false },
};
const query = (props, withMerchant) => ({
  type: 'object',
  additionalProperties: false,
  properties: withMerchant ? { merchant_id: { type: 'integer', minimum: 1 }, ...props } : props,
});

const CHANGE_COLUMNS = [
  ['at', 'time'], ['actor_type', 'actor type'], ['actor', 'actor'], ['merchant_id', 'merchant'], ['action', 'action'],
  ['target', 'target'], ['reason', 'reason'], ['changes', 'old -> new'], ['ip', 'IP'], ['user_agent', 'device'], ['request_id', 'request id'],
];
const REQUEST_COLUMNS = [
  ['at', 'time'], ['kind', 'kind'], ['method', 'method'], ['path', 'path'], ['status', 'status'], ['duration_ms', 'ms'],
  ['actor_type', 'actor type'], ['actor', 'actor'], ['merchant_id', 'merchant'], ['error_code', 'error'], ['summary', 'summary'],
  ['ip', 'IP'], ['user_agent', 'device'], ['request_id', 'request id'],
];
const EXPORT_MAX = 50_000;
const SHOP_API_KINDS = ['api', 'webhook_out'];
/** Platform fees are the superadmin's alone: their change-log rows and requests are left out for everyone else. */
const feesHidden = (req) => (req.user?.is_superadmin ? {} : { hiddenActions: ['fee.'], hiddenPaths: ['/admin/api/fees'] });

/**
 * Log viewer endpoints. The superadmin and platform staff with the logs right: every shop, both logs, CSV, chain
 * check. Shop staff: their own shop only. Staff limited to some shops: the rows of those shops only (no platform
 * rows, no chain check). Shop staff and limited staff do not see the platform's people: their page views are left out
 * and their changes are shown as platform staff (a limited staff member's own rows aside).
 */
export function registerLogRoutes(h, { audit, requestLog, users }) {
  const { route, authed, needPlatform, session, merchantScope, needAny, csv, actor, idParam, shopsOf, assertShop, everyShop } = h;
  const canReadLogs = needPlatform('platform.logs.view');
  // the shop filter of the platform log: only a shop the user sees
  const shopFilter = async (req) => {
    if (req.query.merchant_id != null) assertShop(req, req.query.merchant_id);
  };

  /** The platform's own people the viewer does not see by name: none for the superadmin and staff who see every shop. */
  const hiddenActors = async (req) => (isPlatformSide(req.user) && shopsOf(req) == null
    ? [] : (await users.platformUserIds()).filter((id) => id !== req.user.id));
  const changeFilters = async (req) => ({
    merchantId: req.query.merchant_id, merchantIds: shopsOf(req), actorType: req.query.actor_type, actorId: req.query.actor_id,
    action: req.query.action, from: req.query.from, to: req.query.to, q: req.query.q, beforeId: req.query.before_id, limit: req.query.limit,
    hiddenActions: feesHidden(req).hiddenActions, platformActorIds: await hiddenActors(req),
  });
  const requestFilters = async (req) => ({
    merchantId: req.query.merchant_id, merchantIds: shopsOf(req), kinds: req.query.kind ? [req.query.kind] : null, actorType: req.query.actor_type,
    actorId: req.query.actor_id, status: req.query.status, from: req.query.from, to: req.query.to, q: req.query.q,
    includeBackground: Boolean(req.query.background), beforeId: req.query.before_id, limit: req.query.limit, hiddenPaths: feesHidden(req).hiddenPaths,
    excludeActorIds: await hiddenActors(req),
  });

  async function exportAll(list, filters) {
    const rows = [];
    let beforeId = filters.beforeId;
    while (rows.length < EXPORT_MAX) {
      const page = await list({ ...filters, beforeId, limit: 500 });
      rows.push(...page);
      if (page.length < 500) break;
      beforeId = page[page.length - 1].id;
    }
    return rows.slice(0, EXPORT_MAX);
  }
  const fileName = (kind, q) => `log-${kind}-${q.from ?? 'all'}_${q.to ?? q.from ?? 'all'}.csv`;
  // a shop sees that platform staff exported its log, not what they searched for (an email, an IP)
  const filtersShown = (req, merchantId) => (merchantId != null && isPlatformSide(req.user) && req.query.q ? { ...req.query, q: '***' } : req.query);
  const sendChanges = async (req, reply, filters, merchantId) => {
    const rows = await exportAll((f) => audit.list(f), filters);
    await audit.record({ actor: userActor(actor(req)), merchantId, action: 'logs.export', details: { kind: 'changes', rows: rows.length, filters: filtersShown(req, merchantId) } });
    const flat = rows.map((r) => ({ ...r, changes: r.changes == null ? '' : JSON.stringify(r.changes) }));
    return csv(reply, fileName('changes', req.query), Reports.csv(flat, CHANGE_COLUMNS));
  };
  const sendRequests = async (req, reply, filters, merchantId) => {
    await requestLog.flush();
    const rows = await exportAll((f) => requestLog.list(f), filters);
    await audit.record({ actor: userActor(actor(req)), merchantId, action: 'logs.export', details: { kind: 'requests', rows: rows.length, filters: filtersShown(req, merchantId) } });
    return csv(reply, fileName('requests', req.query), Reports.csv(rows, REQUEST_COLUMNS));
  };

  // ---------- platform (superadmin and staff with platform.logs.view) ----------

  route('GET', '/logs/changes', { ...authed(canReadLogs, shopFilter), schema: { querystring: query(changeProps, true) } },
    async (req) => ({ ok: true, data: await audit.list(await changeFilters(req)) }));

  route('GET', '/logs/changes.csv', { ...authed(canReadLogs, shopFilter), schema: { querystring: query(changeProps, true) } },
    async (req, reply) => sendChanges(req, reply, await changeFilters(req), null));

  route('GET', '/logs/requests', { ...authed(canReadLogs, shopFilter), schema: { querystring: query(requestProps, true) } }, async (req) => {
    await requestLog.flush();
    return { ok: true, data: await requestLog.list(await requestFilters(req)) };
  });

  route('GET', '/logs/requests.csv', { ...authed(canReadLogs, shopFilter), schema: { querystring: query(requestProps, true) } },
    async (req, reply) => sendRequests(req, reply, await requestFilters(req), null));

  // the whole chain, every shop's rows and the platform's: not for staff limited to some shops
  route('POST', '/logs/verify', authed(canReadLogs, everyShop), async (req) => {
    const result = await audit.verify();
    await audit.record({
      actor: userActor(actor(req)), merchantId: null, action: result.ok ? 'audit.verified' : 'audit.broken',
      details: result.ok ? { checked: result.checked, lastId: result.lastId } : { breaks: result.breaks, breakCount: result.breakCount },
    });
    return { ok: true, data: result };
  });

  // ---------- one shop ----------

  const shopChanges = { preHandler: [session, merchantScope, needAny('audit.view')], schema: { params: idParam('mid'), querystring: query(changeProps, false) } };
  const shopRequests = { preHandler: [session, merchantScope, needAny('audit.view', 'api_logs.view')], schema: { params: idParam('mid'), querystring: query(requestProps, false) } };
  const shopChangeFilters = async (req) => ({ ...(await changeFilters(req)), merchantId: req.mid });
  const shopRequestFilters = async (req) => {
    const f = { ...(await requestFilters(req)), merchantId: req.mid };
    if (!can(req.user, 'audit.view')) {
      // developers: their API calls and webhooks only, not what other staff did in the console
      f.kinds = req.query.kind ? (SHOP_API_KINDS.includes(req.query.kind) ? [req.query.kind] : ['none']) : SHOP_API_KINDS;
    }
    return f;
  };

  route('GET', '/m/:mid/logs/changes', shopChanges, async (req) => ({ ok: true, data: await audit.list(await shopChangeFilters(req)) }));
  route('GET', '/m/:mid/logs/changes.csv', shopChanges, async (req, reply) => sendChanges(req, reply, await shopChangeFilters(req), req.mid));
  route('GET', '/m/:mid/logs/requests', shopRequests, async (req) => {
    await requestLog.flush();
    return { ok: true, data: await requestLog.list(await shopRequestFilters(req)) };
  });
  route('GET', '/m/:mid/logs/requests.csv', shopRequests, async (req, reply) => sendRequests(req, reply, await shopRequestFilters(req), req.mid));
}
