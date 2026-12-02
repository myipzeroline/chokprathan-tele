import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request facts (request id, IP, device, who is acting, which shop) available anywhere down the call
 * chain, so the change log and the request log can record them without passing them through every service.
 */
export const requestContext = new AsyncLocalStorage();

export function currentRequest() {
  return requestContext.getStore() ?? null;
}

/** Adds what a route learned (actor, merchant, summary, error code) to the current request; no-op outside one. */
export function annotateRequest(fields) {
  const store = requestContext.getStore();
  if (store) Object.assign(store, fields);
}

export const newRequestId = () => crypto.randomBytes(12).toString('base64url');
