// api/checkout.js — GET /api/checkout?plan=fix-pack|pro-audit|agency-pack
// Creates a pending order, then redirects to the RevenueCat Web Purchase Link with
// our order's app_user_id and preselected package. No money moves on this site.
import { insertService, supabaseServiceConfigured } from '../lib/supabase.js';
import { appUserIdForRef, buildPurchaseLink, generateOrderRef, normalizeAllowedEnvironments, planToProduct, safeEqual } from '../lib/payments.js';

const WINDOW_MS = 60_000;
const buckets = new Map();

function clientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isLimited(key, limit = 20) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= limit) return true;
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (!v.length || now - v[v.length - 1] > WINDOW_MS) buckets.delete(k);
  }
  return false;
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET.' } });
  }
  const wantsJson = String(req.headers?.accept || '').toLowerCase().includes('application/json');
  // Only pass a hostname-shaped site hint back to the request form.
  const rawSite = String(Array.isArray(req.query?.site) ? req.query.site[0] : req.query?.site || '').trim();
  const siteHint = /^[a-zA-Z0-9.-]{1,120}$/.test(rawSite) ? rawSite : '';
  const fallback = (planKey) => {
    const q = new URLSearchParams({ checkout: 'soon' });
    if (planKey) q.set('plan', planKey);
    if (siteHint) q.set('site', siteHint);
    return `/?${q.toString()}#pricing`;
  };
  const unavailable = (status, code, message, planKey = '') => {
    if (wantsJson) return send(res, status, { error: { code, message } });
    res.statusCode = 302;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Location', fallback(planKey));
    res.end();
  };

  if (isLimited('checkout:' + clientIp(req))) {
    return send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many checkout attempts. Wait a minute and try again.' } });
  }

  const plan = String((Array.isArray(req.query?.plan) ? req.query.plan[0] : req.query?.plan) || '').trim().toLowerCase();
  const product = planToProduct(plan);
  if (!product) {
    return send(res, 400, { error: { code: 'INVALID_PLAN', message: 'Choose one of the listed options.' } });
  }

  // PAYMENTS_MODE defaults to 'test' so the live link is never used unless explicitly enabled.
  const mode = String(process.env.PAYMENTS_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test';
  // In test mode the sandbox checkout is reachable only with the private test key,
  // so public visitors never land on a test-mode checkout; they fall back to the request form.
  if (mode === 'test') {
    const testKey = String((Array.isArray(req.query?.key) ? req.query.key[0] : req.query?.key) || '');
    const expected = process.env.CHECKOUT_TEST_KEY || '';
    if (!expected || !safeEqual(testKey, expected)) {
      return unavailable(503, 'CHECKOUT_NOT_AVAILABLE', 'Online checkout is not available right now. Request the service and we will reply with next steps.', plan);
    }
  }
  // Live mode fails closed: never take a real payment unless the webhook is able to confirm it
  // (PRODUCTION events allowed + at least one webhook verifier configured). Otherwise a buyer
  // could be charged while the webhook ignores the event and the order stays pending.
  if (mode === 'live') {
    const envs = normalizeAllowedEnvironments(process.env.REVENUECAT_ALLOWED_ENVIRONMENT || 'SANDBOX');
    const verifier = Boolean(process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET || process.env.REVENUECAT_WEBHOOK_AUTH);
    if (!envs.includes('PRODUCTION') || !verifier) {
      console.error(`checkout unavailable: live mode requires PRODUCTION webhook events and a verifier (production allowed: ${envs.includes('PRODUCTION')}, verifier: ${verifier})`);
      return unavailable(503, 'CHECKOUT_NOT_AVAILABLE', 'Online checkout is not available right now. Request the service and we will reply with next steps.', plan);
    }
  }
  const link = String(mode === 'live' ? process.env.REVENUECAT_PURCHASE_LINK || '' : process.env.REVENUECAT_SANDBOX_LINK || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(link)) {
    return unavailable(503, 'CHECKOUT_NOT_AVAILABLE', 'Online checkout is not available right now. Request the service and we will reply with next steps.', plan);
  }
  if (!supabaseServiceConfigured()) {
    console.error('checkout unavailable: Supabase service role is not configured');
    return unavailable(503, 'CHECKOUT_NOT_AVAILABLE', 'Online checkout is not available right now. Request the service and we will reply with next steps.', plan);
  }

  const ref = generateOrderRef();
  const appUserId = appUserIdForRef(ref);
  try {
    await insertService('orders', {
      public_ref: ref,
      status: 'pending',
      product_id: product.id,
      amount_cents: product.amountCents,
      currency: product.currency,
      provider: 'revenuecat',
      rc_app_user_id: appUserId,
      source: 'web',
      rc_environment: mode === 'live' ? 'PRODUCTION' : 'SANDBOX',
    }, { select: false });
  } catch (err) {
    console.error('checkout order insert failed', err?.message || err);
    return unavailable(502, 'CHECKOUT_FAILED', 'Could not start checkout. Try again, or request the service by email.', plan);
  }

  res.statusCode = 302;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', buildPurchaseLink(link, appUserId, product.packageId));
  res.end();
}
