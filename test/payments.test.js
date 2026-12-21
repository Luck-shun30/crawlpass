import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRODUCTS,
  appUserIdForRef,
  buildPurchaseLink,
  computeSignature,
  decideEvent,
  generateOrderRef,
  normalizeAllowedEnvironments,
  parseSignatureHeader,
  planToProduct,
  verifySignature,
  verifyWebhookAuth,
} from '../lib/payments.js';
import checkoutHandler from '../api/checkout.js';
import orderHandler from '../api/order.js';
import webhookHandler from '../api/revenuecat/webhook.js';

// ---------- Pure helpers ----------

test('catalog: plans map to the three one-time products', () => {
  assert.deepEqual(Object.keys(PRODUCTS).sort(), ['crawlpass_agency_5_pack', 'crawlpass_fix_pack', 'crawlpass_pro_audit']);
  const fix = planToProduct('fix-pack');
  assert.equal(fix.id, 'crawlpass_fix_pack');
  assert.equal(fix.amountCents, 7900);
  assert.equal(fix.packageId, 'fix-pack');
  assert.equal(planToProduct('pro-audit').amountCents, 19900);
  assert.equal(planToProduct('agency-pack').amountCents, 29900);
  assert.equal(planToProduct('agency-5-pack'), null);
  assert.equal(planToProduct('monitor'), null);
  assert.equal(planToProduct(''), null);
});

test('buildPurchaseLink: path app id + package_id, trailing slash trimmed', () => {
  assert.equal(
    buildPurchaseLink('https://pay.rev.cat/tok123/', 'cp_abcdef1234', 'fix-pack'),
    'https://pay.rev.cat/tok123/cp_abcdef1234?package_id=fix-pack',
  );
  assert.equal(buildPurchaseLink('https://pay.rev.cat/tok', 'a b', 'pro-audit'), 'https://pay.rev.cat/tok/a%20b?package_id=pro-audit');
  assert.equal(buildPurchaseLink('https://pay.rev.cat/tok', 'cp_1', ''), 'https://pay.rev.cat/tok/cp_1');
});

test('generateOrderRef: 10 lowercase hex chars; app id is cp_ + ref', () => {
  const a = generateOrderRef();
  const b = generateOrderRef();
  assert.match(a, /^[a-f0-9]{10}$/);
  assert.match(b, /^[a-f0-9]{10}$/);
  assert.notEqual(a, b);
  assert.equal(appUserIdForRef(a), `cp_${a}`);
});

test('verifyWebhookAuth: exact, Bearer prefix, and rejects mismatches', () => {
  assert.equal(verifyWebhookAuth('secret-1', 'secret-1'), true);
  assert.equal(verifyWebhookAuth('Bearer secret-1', 'secret-1'), true);
  assert.equal(verifyWebhookAuth('secret-2', 'secret-1'), false);
  assert.equal(verifyWebhookAuth('', 'secret-1'), false);
  assert.equal(verifyWebhookAuth(undefined, 'secret-1'), false);
  assert.equal(verifyWebhookAuth('secret-1', ''), false);
});

test('parseSignatureHeader + verifySignature: HMAC over "<t>.<raw body>"', () => {
  const raw = Buffer.from('{"api_version":"1.0","event":{"id":"e1"}}', 'utf8');
  const now = 1_797_000_000_000;
  const t = String(Math.floor(now / 1000));
  const sig = computeSignature('sign-secret', t, raw);
  const header = `t=${t},v1=${sig}`;

  assert.deepEqual(parseSignatureHeader(header), { t, v1: sig });
  assert.deepEqual(parseSignatureHeader(`v1=${sig}, t=${t}, extra=1`), { t, v1: sig });
  assert.equal(parseSignatureHeader('garbage'), null);
  assert.equal(parseSignatureHeader(''), null);
  assert.equal(parseSignatureHeader(`t=${t},v1=zz`), null);

  assert.equal(verifySignature({ secret: 'sign-secret', header, rawBody: raw, nowMs: now }), true);
  assert.equal(verifySignature({ secret: 'sign-secret', header, rawBody: Buffer.from('{"tampered":1}'), nowMs: now }), false);
  assert.equal(verifySignature({ secret: 'other-secret', header, rawBody: raw, nowMs: now }), false);
  assert.equal(verifySignature({ secret: 'sign-secret', header, rawBody: raw, nowMs: now + 400_000 }), false);
  assert.equal(verifySignature({ secret: 'sign-secret', header, rawBody: raw, nowMs: now + 200_000 }), true);
  assert.equal(verifySignature({ secret: '', header, rawBody: raw, nowMs: now }), false);
  assert.equal(verifySignature({ secret: 'sign-secret', header: undefined, rawBody: raw, nowMs: now }), false);
});

test('normalizeAllowedEnvironments parses comma lists and arrays', () => {
  assert.deepEqual(normalizeAllowedEnvironments('sandbox, PRODUCTION ,sandbox'), ['SANDBOX', 'PRODUCTION']);
  assert.deepEqual(normalizeAllowedEnvironments(['Sandbox']), ['SANDBOX']);
  assert.deepEqual(normalizeAllowedEnvironments(''), []);
});

const baseOrder = {
  id: 'order-1',
  public_ref: 'abcdef1234',
  status: 'pending',
  product_id: 'crawlpass_fix_pack',
  amount_cents: 7900,
  currency: 'USD',
  rc_app_user_id: 'cp_abcdef1234',
  rc_transaction_id: null,
};

const paidEvent = (over = {}) => ({
  id: 'evt-1',
  type: 'NON_RENEWING_PURCHASE',
  app_user_id: 'cp_abcdef1234',
  product_id: 'crawlpass_fix_pack',
  store: 'RC_BILLING',
  environment: 'SANDBOX',
  price: 79,
  price_in_purchased_currency: 79,
  currency: 'USD',
  transaction_id: 'tx-1',
  cancel_reason: null,
  ...over,
});

test('decideEvent: environment and test events are filtered first', () => {
  assert.deepEqual(decideEvent(null, baseOrder), { action: 'ignore', outcome: 'invalid_event' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'TEST' }), baseOrder), { action: 'ignore', outcome: 'test_event' });
  assert.deepEqual(decideEvent(paidEvent({ environment: 'PRODUCTION' }), baseOrder), { action: 'ignore', outcome: 'ignored_environment' });
  assert.deepEqual(
    decideEvent(paidEvent({ environment: 'PRODUCTION' }), baseOrder, { allowedEnvironments: 'sandbox, production' }),
    { action: 'mark_paid', outcome: 'paid' },
  );
});

test('decideEvent: successful one-time purchase', () => {
  assert.deepEqual(decideEvent(paidEvent(), baseOrder), { action: 'mark_paid', outcome: 'paid' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'INITIAL_PURCHASE' }), baseOrder), { action: 'mark_paid', outcome: 'paid' });
  assert.deepEqual(decideEvent(paidEvent({ price_in_purchased_currency: undefined, price: '79' }), baseOrder), { action: 'mark_paid', outcome: 'paid' });
  assert.deepEqual(decideEvent(paidEvent({ store: undefined }), baseOrder), { action: 'mark_paid', outcome: 'paid' });
  assert.deepEqual(decideEvent(paidEvent({ price: 79.5, price_in_purchased_currency: 79.5 }), baseOrder), { action: 'mark_paid', outcome: 'paid' });
});

test('decideEvent: purchase rejections', () => {
  assert.deepEqual(decideEvent(paidEvent(), null), { action: 'reject', outcome: 'unknown_order' });
  assert.deepEqual(decideEvent(paidEvent(), { ...baseOrder, status: 'refunded' }), { action: 'reject', outcome: 'already_refunded' });
  assert.deepEqual(
    decideEvent(paidEvent(), { ...baseOrder, status: 'paid', rc_transaction_id: 'tx-1' }),
    { action: 'ignore', outcome: 'already_paid' },
  );
  assert.deepEqual(
    decideEvent(paidEvent(), { ...baseOrder, status: 'paid', rc_transaction_id: 'tx-OTHER' }),
    { action: 'reject', outcome: 'already_paid_other_transaction' },
  );
  assert.deepEqual(decideEvent(paidEvent({ product_id: 'crawlpass_pro_audit' }), baseOrder), { action: 'reject', outcome: 'product_mismatch' });
  assert.deepEqual(decideEvent(paidEvent({ currency: 'EUR' }), baseOrder), { action: 'reject', outcome: 'currency_mismatch' });
  assert.deepEqual(decideEvent(paidEvent({ price: 78.99, price_in_purchased_currency: 78.99 }), baseOrder), { action: 'reject', outcome: 'amount_mismatch' });
  assert.deepEqual(decideEvent(paidEvent({ price: null, price_in_purchased_currency: null }), baseOrder), { action: 'reject', outcome: 'amount_mismatch' });
  assert.deepEqual(decideEvent(paidEvent({ price: 'abc', price_in_purchased_currency: 'abc' }), baseOrder), { action: 'reject', outcome: 'amount_mismatch' });
  assert.deepEqual(decideEvent(paidEvent({ store: 'APP_STORE' }), baseOrder), { action: 'reject', outcome: 'store_mismatch' });
});

test('decideEvent: refunds and unrelated events', () => {
  const paid = { ...baseOrder, status: 'paid', rc_transaction_id: 'tx-1', rc_environment: 'SANDBOX' };
  assert.deepEqual(decideEvent(paidEvent({ type: 'REFUND' }), paid), { action: 'mark_refunded', outcome: 'refunded' });
  // A refund for a different transaction than the one that paid this order is rejected.
  assert.deepEqual(decideEvent(paidEvent({ type: 'REFUND', transaction_id: 'tx-OTHER' }), paid), { action: 'reject', outcome: 'refund_transaction_mismatch' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'REFUND', transaction_id: undefined }), paid), { action: 'mark_refunded', outcome: 'refunded' });
  // CANCELLATION has no transaction id in RevenueCat's payload: support reason still refunds.
  assert.deepEqual(decideEvent(paidEvent({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', transaction_id: undefined }), paid), { action: 'mark_refunded', outcome: 'refunded' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT' }), paid), { action: 'mark_refunded', outcome: 'refunded' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' }), paid), { action: 'ignore', outcome: 'ignored_type' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'REFUND' }), baseOrder), { action: 'ignore', outcome: 'refund_unmatched' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'REFUND' }), null), { action: 'ignore', outcome: 'refund_unmatched' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'REFUND' }), { ...paid, status: 'refunded' }), { action: 'ignore', outcome: 'already_refunded' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'RENEWAL' }), paid), { action: 'ignore', outcome: 'ignored_type' });
  assert.deepEqual(decideEvent(paidEvent({ type: 'EXPIRATION' }), paid), { action: 'ignore', outcome: 'ignored_type' });
});

// ---------- In-memory Supabase REST fake ----------

function project(row, select) {
  if (!select || select === '*') return { ...row };
  const out = {};
  for (const k of select.split(',').map((s) => s.trim()).filter(Boolean)) out[k] = row[k] ?? null;
  return out;
}

function fakeRes(status, text) {
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function makeSupabaseFake(seed = {}) {
  const db = {
    orders: (seed.orders || []).map((r) => ({ ...r })),
    payment_events: (seed.payment_events || []).map((r) => ({ ...r })),
  };
  const calls = [];
  let seq = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    const method = String(init.method || 'GET').toUpperCase();
    const table = url.pathname.split('/').filter(Boolean).pop();
    const headers = init.headers || {};
    const prefer = String(headers.Prefer || headers.prefer || '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, table, prefer, url: String(rawUrl), body });
    const rows = db[table];
    if (!rows) return fakeRes(404, JSON.stringify({ message: `unknown table ${table}` }));
    const select = url.searchParams.get('select') || '*';
    const limit = Number(url.searchParams.get('limit') || 0);

    if (method === 'POST') {
      const onConflict = url.searchParams.get('on_conflict');
      const items = Array.isArray(body) ? body : [body];
      const out = [];
      for (const item of items) {
        if (onConflict && prefer.includes('resolution=ignore-duplicates') && rows.some((r) => r[onConflict] === item[onConflict])) continue;
        const row = { id: table === 'orders' ? `order-${++seq}` : undefined, ...item };
        rows.push(row);
        out.push(project(row, select));
      }
      if (prefer.includes('return=minimal')) return fakeRes(201, '');
      return fakeRes(201, JSON.stringify(out));
    }

    const filters = [...url.searchParams.entries()].filter(([k]) => !['select', 'limit', 'order', 'on_conflict'].includes(k));
    const match = (r) => filters.every(([k, v]) => {
      if (v.startsWith('eq.')) return String(r[k] ?? '') === v.slice(3);
      const m = v.match(/^in\.\((.*)\)$/);
      if (m) return m[1].split(',').includes(String(r[k]));
      return true;
    });

    if (method === 'GET') {
      let out = rows.filter(match).map((r) => project(r, select));
      if (limit) out = out.slice(0, limit);
      return fakeRes(200, JSON.stringify(out));
    }
    if (method === 'PATCH') {
      const out = [];
      for (const r of rows.filter(match)) {
        Object.assign(r, body);
        out.push(project(r, select));
      }
      if (prefer.includes('return=minimal')) return fakeRes(204, '');
      return fakeRes(200, JSON.stringify(out));
    }
    return fakeRes(405, '{}');
  };
  return { db, calls, restore() { globalThis.fetch = origFetch; } };
}

// ---------- Handler test helpers ----------

const ENV_KEYS = [
  'SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'REVENUECAT_WEBHOOK_AUTH', 'REVENUECAT_WEBHOOK_SIGNING_SECRET',
  'REVENUECAT_ALLOWED_ENVIRONMENT', 'PAYMENTS_MODE', 'REVENUECAT_SANDBOX_LINK', 'REVENUECAT_PURCHASE_LINK',
  'CHECKOUT_TEST_KEY',
];

let savedEnv;
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function applyEnv(extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_KEY: 'test-service-key',
    REVENUECAT_WEBHOOK_AUTH: 'test-webhook-auth',
    REVENUECAT_SANDBOX_LINK: 'https://pay.rev.cat/sandbox-token',
    REVENUECAT_PURCHASE_LINK: 'https://pay.rev.cat/live-token',
    PAYMENTS_MODE: 'test',
    CHECKOUT_TEST_KEY: 'test-checkout-key',
  });
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function mockRes() {
  const res = { statusCode: 200, headers: {}, body: '' };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.end = (chunk) => { if (chunk !== undefined) res.body = String(chunk); };
  return res;
}

function jsonBody(res) {
  try { return JSON.parse(res.body); } catch { return null; }
}

const seedOrder = (over = {}) => ({
  id: 'order-1', public_ref: 'abcdef1234', status: 'pending', product_id: 'crawlpass_fix_pack',
  amount_cents: 7900, currency: 'USD', provider: 'revenuecat', rc_app_user_id: 'cp_abcdef1234',
  rc_transaction_id: null, rc_environment: null, site: null, customer_email: null, customer_note: null,
  fulfillment_status: 'not_started', ...over,
});

// Calls the Web-standard webhook handler with a real Request (raw body bytes preserved).
async function callWebhook(payload, { headers = {}, raw, method = 'POST' } = {}) {
  const h = new Headers({ authorization: 'test-webhook-auth', 'content-type': 'application/json' });
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) h.delete(k);
    else h.set(k, v);
  }
  const init = { method, headers: h };
  if (method !== 'GET' && method !== 'HEAD') init.body = raw !== undefined ? raw : JSON.stringify(payload);
  const res = await webhookHandler.fetch(new Request('https://crawlpass-eta.vercel.app/api/revenuecat/webhook', init));
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body, text, headers: res.headers };
}

// ---------- Checkout handler ----------

test('checkout: creates a pending order and redirects to sandbox link in test mode with the private test key', async () => {
  applyEnv({ PAYMENTS_MODE: 'test' });
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'application/json' }, query: { plan: 'fix-pack', key: 'test-checkout-key' } }, res);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(fake.db.orders.length, 1);
    const order = fake.db.orders[0];
    assert.match(order.public_ref, /^[a-f0-9]{10}$/);
    assert.equal(order.status, 'pending');
    assert.equal(order.product_id, 'crawlpass_fix_pack');
    assert.equal(order.amount_cents, 7900);
    assert.equal(order.currency, 'USD');
    assert.equal(order.rc_app_user_id, `cp_${order.public_ref}`);
    assert.equal(order.rc_environment, 'SANDBOX');
    assert.equal(res.headers.location, `https://pay.rev.cat/sandbox-token/cp_${order.public_ref}?package_id=fix-pack`);
  } finally { fake.restore(); }
});

test('checkout: live mode uses the production link; pro-audit maps to pro-audit package', async () => {
  applyEnv({ PAYMENTS_MODE: 'live', REVENUECAT_ALLOWED_ENVIRONMENT: 'PRODUCTION' });
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'application/json' }, query: { plan: 'pro-audit' } }, res);
    assert.equal(res.statusCode, 302);
    const order = fake.db.orders[0];
    assert.equal(order.amount_cents, 19900);
    assert.equal(order.rc_environment, 'PRODUCTION');
    assert.equal(res.headers.location, `https://pay.rev.cat/live-token/cp_${order.public_ref}?package_id=pro-audit`);
  } finally { fake.restore(); }
});

test('checkout: live mode fails closed unless PRODUCTION events are allowed and a webhook verifier is set', async () => {
  const cases = [
    { name: 'no PRODUCTION allowed', env: { PAYMENTS_MODE: 'live' } },
    { name: 'SANDBOX only', env: { PAYMENTS_MODE: 'live', REVENUECAT_ALLOWED_ENVIRONMENT: 'SANDBOX', REVENUECAT_WEBHOOK_SIGNING_SECRET: 'sign-secret' } },
    { name: 'no verifier', env: { PAYMENTS_MODE: 'live', REVENUECAT_ALLOWED_ENVIRONMENT: 'PRODUCTION', REVENUECAT_WEBHOOK_AUTH: undefined, REVENUECAT_WEBHOOK_SIGNING_SECRET: undefined } },
  ];
  for (const c of cases) {
    applyEnv(c.env);
    const fake = makeSupabaseFake();
    try {
      const api = mockRes();
      await checkoutHandler({ method: 'GET', headers: { accept: 'application/json' }, query: { plan: 'fix-pack' } }, api);
      assert.equal(api.statusCode, 503, c.name);
      assert.equal(jsonBody(api).error.code, 'CHECKOUT_NOT_AVAILABLE', c.name);
      const browser = mockRes();
      await checkoutHandler({ method: 'GET', headers: { accept: 'text/html' }, query: { plan: 'fix-pack' } }, browser);
      assert.equal(browser.statusCode, 302, c.name);
      assert.equal(browser.headers.location, '/?checkout=soon&plan=fix-pack#pricing', c.name);
      assert.equal(fake.db.orders.length, 0, c.name);
    } finally { fake.restore(); }
  }
  // HMAC-only live config is accepted.
  applyEnv({ PAYMENTS_MODE: 'live', REVENUECAT_ALLOWED_ENVIRONMENT: 'PRODUCTION', REVENUECAT_WEBHOOK_AUTH: undefined, REVENUECAT_WEBHOOK_SIGNING_SECRET: 'sign-secret' });
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'application/json' }, query: { plan: 'fix-pack' } }, res);
    assert.equal(res.statusCode, 302);
    assert.equal(fake.db.orders.length, 1);
  } finally { fake.restore(); }
});

test('checkout: missing link -> 503 JSON for API clients, redirect for browsers', async () => {
  applyEnv({ REVENUECAT_SANDBOX_LINK: undefined });
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'application/json' }, query: { plan: 'fix-pack', key: 'test-checkout-key' } }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(jsonBody(res).error.code, 'CHECKOUT_NOT_AVAILABLE');
    assert.equal(fake.db.orders.length, 0);

    const res2 = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'text/html' }, query: { plan: 'fix-pack', key: 'test-checkout-key', site: 'example.com' } }, res2);
    assert.equal(res2.statusCode, 302);
    assert.equal(res2.headers.location, '/?checkout=soon&plan=fix-pack&site=example.com#pricing');
  } finally { fake.restore(); }
});

test('checkout: test mode without the private test key falls back to the request form and creates no order', async () => {
  applyEnv({ PAYMENTS_MODE: 'test' });
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'text/html' }, query: { plan: 'fix-pack' } }, res);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, '/?checkout=soon&plan=fix-pack#pricing');
    assert.equal(fake.db.orders.length, 0);

    const wrong = mockRes();
    await checkoutHandler({ method: 'GET', headers: { accept: 'application/json' }, query: { plan: 'fix-pack', key: 'wrong' } }, wrong);
    assert.equal(wrong.statusCode, 503);
    assert.equal(fake.db.orders.length, 0);
  } finally { fake.restore(); }
});

test('checkout: invalid plan is 400 and non-GET is 405', async () => {
  applyEnv();
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await checkoutHandler({ method: 'GET', headers: {}, query: { plan: 'monitor' } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(jsonBody(res).error.code, 'INVALID_PLAN');
    const res2 = mockRes();
    await checkoutHandler({ method: 'POST', headers: {}, query: {} }, res2);
    assert.equal(res2.statusCode, 405);
    assert.equal(fake.db.orders.length, 0);
  } finally { fake.restore(); }
});

// ---------- Webhook handler ----------

test('webhook: 503 when no verifier (auth or signing secret) is configured', async () => {
  applyEnv({ REVENUECAT_WEBHOOK_AUTH: undefined, REVENUECAT_WEBHOOK_SIGNING_SECRET: undefined });
  const fake = makeSupabaseFake();
  try {
    const r = await callWebhook(paidEvent());
    assert.equal(r.status, 503);
  } finally { fake.restore(); }
});

test('webhook: HMAC-only config accepts a valid signature without an Authorization header', async () => {
  applyEnv({ REVENUECAT_WEBHOOK_AUTH: undefined, REVENUECAT_WEBHOOK_SIGNING_SECRET: 'sign-secret' });
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const payload = { api_version: '1.0', event: paidEvent() };
    const raw = JSON.stringify(payload);
    const t = String(Math.floor(Date.now() / 1000));
    const sigHeaders = { authorization: undefined, 'x-revenuecat-webhook-signature': `t=${t},v1=${computeSignature('sign-secret', t, raw)}` };

    // Unsigned request is rejected when HMAC signing is the configured verifier.
    const unsigned = await callWebhook(payload, { headers: { authorization: undefined }, raw });
    assert.equal(unsigned.status, 401);
    assert.equal(fake.db.payment_events.length, 0);
    assert.equal(fake.db.orders[0].status, 'pending');

    const r = await callWebhook(payload, { headers: sigHeaders, raw });
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'paid');
    assert.equal(fake.db.orders[0].status, 'paid');
  } finally { fake.restore(); }
});

test('webhook: valid HMAC over a pretty-printed raw body is accepted without re-serialization', async () => {
  applyEnv({ REVENUECAT_WEBHOOK_AUTH: undefined, REVENUECAT_WEBHOOK_SIGNING_SECRET: 'sign-secret' });
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const raw = `{\n  "api_version": "1.0",\n  "event": ${JSON.stringify(paidEvent(), null, 2).replace(/\n/g, '\n  ')}\n}\n`;
    const t = String(Math.floor(Date.now() / 1000));
    const sig = computeSignature('sign-secret', t, raw);
    const r = await callWebhook(null, { headers: { authorization: undefined, 'x-revenuecat-webhook-signature': `t=${t},v1=${sig}` }, raw });
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'paid');
    assert.equal(fake.db.orders[0].status, 'paid');
  } finally { fake.restore(); }
});

test('webhook: wrong authorization is 401 and writes nothing', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const r = await callWebhook(paidEvent(), { headers: { authorization: 'wrong-value' } });
    assert.equal(r.status, 401);
    assert.equal(fake.db.payment_events.length, 0);
    assert.equal(fake.db.orders[0].status, 'pending');
  } finally { fake.restore(); }
});

test('webhook: invalid or stale HMAC signature is 401', async () => {
  applyEnv({ REVENUECAT_WEBHOOK_SIGNING_SECRET: 'sign-secret' });
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const payload = paidEvent();
    const res = await callWebhook(payload, { headers: { 'x-revenuecat-webhook-signature': 't=123,v1=' + 'a'.repeat(64) } });
    assert.equal(res.status, 401);

    const t = String(Math.floor(Date.now() / 1000) - 900);
    const raw = JSON.stringify(payload);
    const stale = await callWebhook(payload, { headers: { 'x-revenuecat-webhook-signature': `t=${t},v1=${computeSignature('sign-secret', t, raw)}` } });
    assert.equal(stale.status, 401);
    assert.equal(fake.db.payment_events.length, 0);
    assert.equal(fake.db.orders[0].status, 'pending');
  } finally { fake.restore(); }
});

test('webhook: signed NON_RENEWING_PURCHASE marks the order paid and is idempotent on replay', async () => {
  applyEnv({ REVENUECAT_WEBHOOK_SIGNING_SECRET: 'sign-secret' });
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const payload = { api_version: '1.0', event: paidEvent() };
    const raw = JSON.stringify(payload);
    const t = String(Math.floor(Date.now() / 1000));
    const headers = { authorization: 'test-webhook-auth', 'x-revenuecat-webhook-signature': `t=${t},v1=${computeSignature('sign-secret', t, raw)}` };

    const res = await callWebhook(payload, { headers, raw });
    assert.equal(res.status, 200);
    assert.equal(res.body.duplicate, false);
    assert.equal(res.body.outcome, 'paid');

    const order = fake.db.orders[0];
    assert.equal(order.status, 'paid');
    assert.equal(order.rc_transaction_id, 'tx-1');
    assert.equal(order.rc_environment, 'SANDBOX');
    assert.equal(order.rc_event_id, 'evt-1');
    assert.ok(order.paid_at);
    assert.equal(fake.db.payment_events.length, 1);
    assert.equal(fake.db.payment_events[0].outcome, 'paid');
    assert.equal(fake.db.payment_events[0].order_ref, 'abcdef1234');
    assert.ok(fake.db.payment_events[0].processed_at);

    // Replay the exact same event: no second write, 200 duplicate.
    const replay = await callWebhook(payload, { headers, raw });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.outcome, 'paid');
    assert.equal(fake.db.payment_events.length, 1);
    assert.equal(fake.db.orders.filter((o) => o.status === 'paid').length, 1);
  } finally { fake.restore(); }
});

test('webhook: unknown order returns 200 with outcome unknown_order and leaves orders alone', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder({ rc_app_user_id: 'cp_other' })] });
  try {
    const res = await callWebhook({ api_version: '1.0', event: paidEvent() });
    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, 'unknown_order');
    assert.equal(fake.db.orders[0].status, 'pending');
    assert.equal(fake.db.payment_events[0].outcome, 'unknown_order');
  } finally { fake.restore(); }
});

test('webhook: production event is ignored while only SANDBOX is allowed', async () => {
  applyEnv({ REVENUECAT_ALLOWED_ENVIRONMENT: 'SANDBOX' });
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const res = await callWebhook({ api_version: '1.0', event: paidEvent({ environment: 'PRODUCTION' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, 'ignored_environment');
    assert.equal(fake.db.orders[0].status, 'pending');
  } finally { fake.restore(); }
});

test('webhook: REFUND moves a paid order to refunded', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder({ status: 'paid', rc_transaction_id: 'tx-1', rc_environment: 'SANDBOX' })] });
  try {
    const res = await callWebhook({ api_version: '1.0', event: paidEvent({ id: 'evt-r', type: 'REFUND' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, 'refunded');
    assert.equal(fake.db.orders[0].status, 'refunded');
    assert.ok(fake.db.orders[0].refunded_at);
  } finally { fake.restore(); }
});

test('webhook: REFUND for a different transaction is rejected and the order stays paid', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder({ status: 'paid', rc_transaction_id: 'tx-1', rc_environment: 'SANDBOX' })] });
  try {
    const res = await callWebhook({ api_version: '1.0', event: paidEvent({ id: 'evt-r2', type: 'REFUND', transaction_id: 'tx-OTHER' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, 'refund_transaction_mismatch');
    assert.equal(fake.db.orders[0].status, 'paid');
    assert.equal(fake.db.orders[0].refunded_at || null, null);
    assert.equal(fake.db.payment_events[0].outcome, 'refund_transaction_mismatch');
  } finally { fake.restore(); }
});

test('webhook: malformed JSON or missing event is 400', async () => {
  applyEnv();
  const fake = makeSupabaseFake();
  try {
    const res = await callWebhook(null, { raw: '{not json' });
    assert.equal(res.status, 400);
    const res2 = await callWebhook({ api_version: '1.0' });
    assert.equal(res2.status, 400);
    const getRes = await callWebhook(null, { method: 'GET' });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');
  } finally { fake.restore(); }
});

// ---------- Order handler ----------

test('order GET: returns safe status only; paid flag follows the order row', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder({ customer_email: 'buyer@example.com', customer_note: 'secret note' })] });
  try {
    const res = mockRes();
    await orderHandler({ method: 'GET', headers: {}, query: { ref: 'abcdef1234' } }, res);
    assert.equal(res.statusCode, 200);
    const body = jsonBody(res);
    assert.equal(body.order.paid, false);
    assert.equal(body.order.status, 'pending');
    assert.equal(body.order.product, 'CrawlPass Fix Pack');
    assert.equal(body.order.amountCents, 7900);
    assert.equal(body.order.isTest, false);
    assert.equal(body.order.siteProvided, false);
    assert.equal('customer_email' in body.order, false);
    assert.equal(JSON.stringify(body).includes('buyer@example.com'), false);
    assert.equal(JSON.stringify(body).includes('secret note'), false);

    // Webhook marks it paid in the same fake DB -> GET now reports paid + test env.
    const hook = await callWebhook({ api_version: '1.0', event: paidEvent() });
    assert.equal(hook.status, 200);
    const res2 = mockRes();
    await orderHandler({ method: 'GET', headers: {}, query: { ref: 'abcdef1234' } }, res2);
    const body2 = jsonBody(res2);
    assert.equal(body2.order.paid, true);
    assert.equal(body2.order.isTest, true);
    assert.equal(res2.headers['cache-control'], 'no-store');
  } finally { fake.restore(); }
});

test('order GET: 400 bad ref, 404 unknown ref', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const bad = mockRes();
    await orderHandler({ method: 'GET', headers: {}, query: { ref: 'not-a-ref' } }, bad);
    assert.equal(bad.statusCode, 400);
    const missing = mockRes();
    await orderHandler({ method: 'GET', headers: {}, query: { ref: '0000000000' } }, missing);
    assert.equal(missing.statusCode, 404);
  } finally { fake.restore(); }
});

test('order POST: attaches contact details without changing payment state', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder()] });
  try {
    const res = mockRes();
    await orderHandler({
      method: 'POST', headers: {}, body: { ref: 'abcdef1234', email: 'Buyer@Example.com', site: 'example.com', note: 'Please fix schema', company: '' },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonBody(res), { ok: true });
    const order = fake.db.orders[0];
    assert.equal(order.customer_email, 'buyer@example.com');
    assert.equal(order.site, 'example.com');
    assert.equal(order.customer_note, 'Please fix schema');
    assert.equal(order.status, 'pending');
    assert.equal(order.paid_at || null, null);
    assert.equal(jsonBody(res).order, undefined);

    // Honeypot: pretend success, write nothing.
    const hp = mockRes();
    await orderHandler({ method: 'POST', headers: {}, body: { ref: 'abcdef1234', email: 'bot@example.com', company: 'Bot Inc' } }, hp);
    assert.equal(hp.statusCode, 200);
    assert.equal(fake.db.orders[0].customer_email, 'buyer@example.com');

    const invalid = mockRes();
    await orderHandler({ method: 'POST', headers: {}, body: { ref: 'abcdef1234', email: 'not-an-email' } }, invalid);
    assert.equal(invalid.statusCode, 400);

    const unknown = mockRes();
    await orderHandler({ method: 'POST', headers: {}, body: { ref: '0000000000', email: 'buyer@example.com' } }, unknown);
    assert.equal(unknown.statusCode, 404);
  } finally { fake.restore(); }
});

test('order POST: never overwrites or clears contact details already stored on a paid order', async () => {
  applyEnv();
  const fake = makeSupabaseFake({ orders: [seedOrder({ status: 'paid', rc_environment: 'PRODUCTION', customer_email: 'buyer@example.com', site: 'buyer.com', customer_note: 'first note' })] });
  try {
    const res = mockRes();
    await orderHandler({
      method: 'POST', headers: {}, body: { ref: 'abcdef1234', email: 'attacker@example.com', site: '', note: 'overwrite', company: '' },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonBody(res), { ok: true });
    const order = fake.db.orders[0];
    assert.equal(order.customer_email, 'buyer@example.com');
    assert.equal(order.site, 'buyer.com');
    assert.equal(order.customer_note, 'first note');

    // A second request on an order that has an email but no site can fill only the empty field.
    const fake2 = makeSupabaseFake({ orders: [seedOrder({ status: 'paid', rc_environment: 'PRODUCTION', customer_email: 'buyer@example.com', site: null, customer_note: null })] });
    try {
      const res2 = mockRes();
      await orderHandler({ method: 'POST', headers: {}, body: { ref: 'abcdef1234', email: 'other@example.com', site: 'buyer.com', note: 'hello', company: '' } }, res2);
      assert.equal(res2.statusCode, 200);
      const o = fake2.db.orders[0];
      assert.equal(o.customer_email, 'buyer@example.com');
      assert.equal(o.site, 'buyer.com');
      assert.equal(o.customer_note, 'hello');
    } finally { fake2.restore(); }
  } finally { fake.restore(); }
});

test('order handler: 503 when service role missing, 405 for other methods', async () => {
  applyEnv({ SUPABASE_SERVICE_KEY: undefined });
  const fake = makeSupabaseFake();
  try {
    const res = mockRes();
    await orderHandler({ method: 'GET', headers: {}, query: { ref: 'abcdef1234' } }, res);
    assert.equal(res.statusCode, 503);
  } finally { fake.restore(); }
  applyEnv();
  const res2 = mockRes();
  await orderHandler({ method: 'DELETE', headers: {} }, res2);
  assert.equal(res2.statusCode, 405);
});
