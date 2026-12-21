// api/order.js — order status lookup + buyer details for the post-checkout page.
// GET  ?ref=<10 hex>  -> safe status fields only (no email, no note)
// POST { ref, email, site, note, company } -> attaches contact details; never changes payment state
import { patchService, selectService, supabaseServiceConfigured } from '../lib/supabase.js';
import { PAID_STATUSES, PRODUCTS } from '../lib/payments.js';

const REF_RE = /^[a-f0-9]{10}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const WINDOW_MS = 60_000;
const buckets = new Map();

function clientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isLimited(key, limit = 10) {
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

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readRef(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw ?? '').trim().toLowerCase();
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET or POST.' } });
  }
  if (!supabaseServiceConfigured()) {
    return send(res, 503, { error: { code: 'NOT_CONFIGURED', message: 'Order lookup is temporarily unavailable.' } });
  }

  if (req.method === 'GET') {
    const ref = readRef(req.query?.ref);
    if (!REF_RE.test(ref)) {
      return send(res, 400, { error: { code: 'INVALID_REF', message: 'Invalid order reference.' } });
    }
    try {
      const rows = await selectService(
        'orders',
        `public_ref=eq.${ref}&select=public_ref,status,product_id,amount_cents,currency,created_at,paid_at,refunded_at,rc_environment,site,fulfillment_status&limit=1`,
      );
      if (!rows.length) {
        return send(res, 404, { error: { code: 'NOT_FOUND', message: 'Order not found.' } });
      }
      const o = rows[0];
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, {
        ok: true,
        order: {
          ref: o.public_ref,
          product: PRODUCTS[o.product_id]?.name || o.product_id,
          productId: o.product_id,
          amountCents: o.amount_cents,
          currency: o.currency,
          status: o.status,
          paid: PAID_STATUSES.includes(o.status),
          isTest: o.rc_environment === 'SANDBOX',
          createdAt: o.created_at || null,
          paidAt: o.paid_at || null,
          refundedAt: o.refunded_at || null,
          siteProvided: Boolean(o.site),
          fulfillment: o.fulfillment_status || 'not_started',
        },
      });
    } catch (err) {
      console.error('order select failed', err?.message || err);
      return send(res, 500, { error: { code: 'LOAD_FAILED', message: 'Could not load the order.' } });
    }
  }

  // POST: attach buyer details. Only contact fields are written; status/payment columns are never touched here.
  if (isLimited('order-details:' + clientIp(req))) {
    return send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a minute.' } });
  }
  const body = readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return send(res, 400, { error: { code: 'BAD_JSON', message: 'Send a JSON body.' } });
  }
  if (typeof body.company === 'string' && body.company.trim() !== '') {
    return send(res, 200, { ok: true });
  }
  const ref = readRef(body.ref);
  const email = String(body.email ?? '').trim().toLowerCase();
  const site = String(body.site ?? '').trim().slice(0, 300);
  const note = String(body.note ?? '').trim().slice(0, 1000);
  if (!REF_RE.test(ref)) {
    return send(res, 400, { error: { code: 'INVALID_REF', message: 'Invalid order reference.' } });
  }
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return send(res, 400, { error: { code: 'INVALID_EMAIL', message: 'Enter a valid email address so we can reply.' } });
  }
  try {
    // Attach-only: read what is already stored and fill empty fields only. Contact details
    // are never overwritten or cleared by a later request (anyone with the ref could try).
    const existing = await selectService(
      'orders',
      `public_ref=eq.${ref}&select=id,public_ref,customer_email,site,customer_note&limit=1`,
    );
    if (!existing.length) {
      return send(res, 404, { error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    }
    const current = existing[0];
    const patch = {};
    if (email && !current.customer_email) patch.customer_email = email;
    if (site && !current.site) patch.site = site;
    if (note && !current.customer_note) patch.customer_note = note;
    if (!Object.keys(patch).length) {
      return send(res, 200, { ok: true });
    }
    patch.updated_at = new Date().toISOString();
    const rows = await patchService(
      'orders',
      `id=eq.${encodeURIComponent(current.id)}&select=public_ref,status`,
      patch,
    );
    if (!Array.isArray(rows) || !rows.length) {
      return send(res, 404, { error: { code: 'NOT_FOUND', message: 'Order not found.' } });
    }
    return send(res, 200, { ok: true });
  } catch (err) {
    console.error('order details update failed', err?.message || err);
    return send(res, 500, { error: { code: 'STORE_FAILED', message: 'Could not save your details. Please email us instead.' } });
  }
}
