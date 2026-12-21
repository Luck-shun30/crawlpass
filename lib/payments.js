// lib/payments.js — pure payment helpers for CrawlPass (RevenueCat Billing, one-time products).
// No I/O here: everything is deterministic and unit-tested in test/payments.test.js.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Product catalog. IDs must match the RevenueCat products and the packages in the
// crawlpass_services offering. Prices are the expected server-side amounts in cents.
export const PRODUCTS = Object.freeze({
  crawlpass_fix_pack: Object.freeze({
    plan: 'fix-pack', name: 'CrawlPass Fix Pack', amountCents: 7900, currency: 'USD', packageId: 'fix-pack',
  }),
  crawlpass_pro_audit: Object.freeze({
    plan: 'pro-audit', name: 'CrawlPass Pro Audit', amountCents: 19900, currency: 'USD', packageId: 'pro-audit',
  }),
  crawlpass_agency_5_pack: Object.freeze({
    plan: 'agency-pack', name: 'CrawlPass Agency 5-Pack', amountCents: 29900, currency: 'USD', packageId: 'agency-5-pack',
  }),
});

export const PAID_STATUSES = Object.freeze(['paid', 'fulfilling', 'delivered']);
const PAID_TYPES = new Set(['NON_RENEWING_PURCHASE', 'INITIAL_PURCHASE']);

export function planToProduct(plan) {
  const wanted = String(plan || '').trim().toLowerCase();
  for (const [id, def] of Object.entries(PRODUCTS)) {
    if (def.plan === wanted) return { id, ...def };
  }
  return null;
}

// RevenueCat Web Purchase Link (identified customer):
//   <base>/<url-encoded app_user_id>?package_id=<packageId>
export function buildPurchaseLink(baseLink, appUserId, packageId) {
  const base = String(baseLink || '').trim().replace(/\/+$/, '');
  const url = `${base}/${encodeURIComponent(String(appUserId))}`;
  return packageId ? `${url}?package_id=${encodeURIComponent(String(packageId))}` : url;
}

export function generateOrderRef() {
  return randomBytes(5).toString('hex'); // 10 lowercase hex chars, 40 bits
}

export function appUserIdForRef(ref) {
  return `cp_${ref}`;
}

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// RevenueCat sends the configured Authorization header value verbatim. We also
// accept the same value with a "Bearer " prefix so either form works.
export function verifyWebhookAuth(headerValue, expected) {
  if (typeof expected !== 'string' || !expected) return false;
  const got = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof got !== 'string' || !got) return false;
  return safeEqual(got, expected) || safeEqual(got, `Bearer ${expected}`);
}

export function parseSignatureHeader(header) {
  if (typeof header !== 'string' || !header.trim()) return null;
  let t = null;
  let v1 = null;
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) t = v;
    else if (k === 'v1' && /^[a-f0-9]{64}$/i.test(v)) v1 = v.toLowerCase();
  }
  if (!t || !v1) return null;
  return { t, v1 };
}

export function computeSignature(secret, t, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  return createHmac('sha256', String(secret)).update(`${t}.${body}`).digest('hex');
}

// Header: X-RevenueCat-Webhook-Signature: t=<unix_seconds>,v1=<hex>
// HMAC-SHA256 over "<t>.<raw body>". Reject timestamps older/newer than toleranceSec.
export function verifySignature({ secret, header, rawBody, nowMs = Date.now(), toleranceSec = 300 } = {}) {
  if (typeof secret !== 'string' || !secret) return false;
  const parsed = parseSignatureHeader(Array.isArray(header) ? header[0] : header);
  if (!parsed) return false;
  const tNum = Number(parsed.t);
  if (!Number.isFinite(tNum)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tNum) > toleranceSec) return false;
  const expected = computeSignature(secret, parsed.t, rawBody);
  return safeEqual(parsed.v1, expected);
}

export function sha256Hex(rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  return createHash('sha256').update(body).digest('hex');
}

export function normalizeAllowedEnvironments(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return [...new Set(list.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
}

// Decide what a verified webhook event should do to an order. Pure function.
// Returns { action: 'mark_paid' | 'mark_refunded' | 'ignore' | 'reject', outcome }.
export function decideEvent(event, order, { allowedEnvironments = ['SANDBOX'] } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return { action: 'ignore', outcome: 'invalid_event' };
  const envs = normalizeAllowedEnvironments(allowedEnvironments);
  const env = String(event.environment || '').toUpperCase();
  const type = String(event.type || '').toUpperCase();

  if (type === 'TEST') return { action: 'ignore', outcome: 'test_event' };
  if (!env || !envs.includes(env)) return { action: 'ignore', outcome: 'ignored_environment' };

  if (PAID_TYPES.has(type)) {
    if (!order) return { action: 'reject', outcome: 'unknown_order' };
    if (order.status === 'refunded') return { action: 'reject', outcome: 'already_refunded' };
    const txId = event.transaction_id != null ? String(event.transaction_id) : '';
    if (PAID_STATUSES.includes(order.status)) {
      if (txId && order.rc_transaction_id && txId === String(order.rc_transaction_id)) {
        return { action: 'ignore', outcome: 'already_paid' };
      }
      return { action: 'reject', outcome: 'already_paid_other_transaction' };
    }
    if (String(event.product_id || '') !== String(order.product_id || '')) {
      return { action: 'reject', outcome: 'product_mismatch' };
    }
    if (String(event.currency || '').toUpperCase() !== String(order.currency || 'USD').toUpperCase()) {
      return { action: 'reject', outcome: 'currency_mismatch' };
    }
    const rawPrice = event.price_in_purchased_currency ?? event.price;
    const priceNum = Number(rawPrice);
    if (rawPrice === null || rawPrice === undefined || rawPrice === '' || !Number.isFinite(priceNum)) {
      return { action: 'reject', outcome: 'amount_mismatch' };
    }
    const paidCents = Math.round(priceNum * 100);
    if (paidCents < Number(order.amount_cents)) return { action: 'reject', outcome: 'amount_mismatch' };
    const store = event.store != null ? String(event.store) : '';
    if (store && store !== 'RC_BILLING') return { action: 'reject', outcome: 'store_mismatch' };
    return { action: 'mark_paid', outcome: 'paid' };
  }

  const isRefund =
    type === 'REFUND' ||
    (type === 'CANCELLATION' && String(event.cancel_reason || '').toUpperCase() === 'CUSTOMER_SUPPORT');
  if (isRefund) {
    if (!order) return { action: 'ignore', outcome: 'refund_unmatched' };
    if (order.status === 'refunded') return { action: 'ignore', outcome: 'already_refunded' };
    if (!PAID_STATUSES.includes(order.status)) return { action: 'ignore', outcome: 'refund_unmatched' };
    // A refund must belong to the transaction that paid this order (when both ids exist).
    const refundTx = event.transaction_id != null ? String(event.transaction_id) : '';
    const orderTx = order.rc_transaction_id != null ? String(order.rc_transaction_id) : '';
    if (refundTx && orderTx && refundTx !== orderTx) {
      return { action: 'reject', outcome: 'refund_transaction_mismatch' };
    }
    return { action: 'mark_refunded', outcome: 'refunded' };
  }

  return { action: 'ignore', outcome: 'ignored_type' };
}
