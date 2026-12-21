// api/revenuecat/webhook.js — POST /api/revenuecat/webhook
// RevenueCat webhook: verify auth + optional HMAC, record the event once (event.id),
// then update the matching order only when payment checks pass. HTTP 200 = handled.
import { insertService, patchService, selectService, supabaseServiceConfigured } from '../../lib/supabase.js';
import {
  PAID_STATUSES,
  decideEvent,
  normalizeAllowedEnvironments,
  sha256Hex,
  verifySignature,
  verifyWebhookAuth,
} from '../../lib/payments.js';

// Vercel: keep the body raw so the HMAC can be checked over the exact bytes.
export const config = { api: { bodyParser: false }, maxDuration: 15 };

const MAX_BODY = 256_000;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody);
  if (typeof req.rawBody === 'string') return Promise.resolve(Buffer.from(req.rawBody, 'utf8'));
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (typeof req.body === 'string') return Promise.resolve(Buffer.from(req.body, 'utf8'));
  if (req.body && typeof req.body === 'object') return Promise.resolve(Buffer.from(JSON.stringify(req.body), 'utf8'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += c.length;
      if (total > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function short(value, max = 200) {
  if (value === null || value === undefined) return null;
  return String(value).slice(0, max);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' } });
  }

  const authSecret = process.env.REVENUECAT_WEBHOOK_AUTH || '';
  const signingSecret = process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET || '';
  // At least one verifier must be configured: static Authorization header and/or HMAC signing.
  if ((!authSecret && !signingSecret) || !supabaseServiceConfigured()) {
    return send(res, 503, { error: { code: 'NOT_CONFIGURED', message: 'Webhook is not configured.' } });
  }

  if (authSecret) {
    const authHeader = req.headers?.authorization ?? req.headers?.Authorization;
    if (!verifyWebhookAuth(authHeader, authSecret)) {
      return send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Invalid authorization.' } });
    }
  }

  let raw;
  try {
    raw = await readRawBody(req);
  } catch (err) {
    if (err?.code === 'TOO_LARGE') {
      return send(res, 413, { error: { code: 'TOO_LARGE', message: 'Body too large.' } });
    }
    return send(res, 400, { error: { code: 'BAD_BODY', message: 'Could not read the request body.' } });
  }

  if (signingSecret) {
    const sigHeader = req.headers?.['x-revenuecat-webhook-signature'] ?? req.headers?.['X-RevenueCat-Webhook-Signature'];
    if (!verifySignature({ secret: signingSecret, header: sigHeader, rawBody: raw })) {
      return send(res, 401, { error: { code: 'INVALID_SIGNATURE', message: 'Invalid signature.' } });
    }
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return send(res, 400, { error: { code: 'BAD_JSON', message: 'Invalid JSON body.' } });
  }
  const event = payload && typeof payload === 'object' ? payload.event : null;
  if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string' || !event.type) {
    return send(res, 400, { error: { code: 'INVALID_EVENT', message: 'Missing event.' } });
  }

  const allowedEnvironments = normalizeAllowedEnvironments(process.env.REVENUECAT_ALLOWED_ENVIRONMENT || 'SANDBOX');
  const eventId = typeof event.id === 'string' && event.id.trim()
    ? event.id.trim().slice(0, 200)
    : `sha256:${sha256Hex(raw)}`;
  const primaryUserId = typeof event.app_user_id === 'string' ? event.app_user_id.slice(0, 200) : null;
  const nowIso = new Date().toISOString();
  const tsMs = Number(event.event_timestamp_ms);

  // 1. Idempotency ledger. The first delivery inserts the event; duplicates get [] back.
  try {
    const inserted = await insertService('payment_events', {
      id: eventId,
      provider: 'revenuecat',
      type: String(event.type).slice(0, 60),
      environment: short(event.environment, 20),
      order_ref: null,
      product_id: short(event.product_id, 120),
      rc_app_user_id: primaryUserId,
      received_at: nowIso,
      event_ts_ms: Number.isFinite(tsMs) ? Math.round(tsMs) : null,
    }, { onConflict: 'id', ignoreDuplicates: true, select: 'id,processed_at' });

    if (!Array.isArray(inserted) || inserted.length === 0) {
      const existing = await selectService(
        'payment_events',
        `id=eq.${encodeURIComponent(eventId)}&select=id,processed_at,outcome,order_ref&limit=1`,
      );
      if (existing.length && existing[0].processed_at) {
        return send(res, 200, { ok: true, duplicate: true, outcome: existing[0].outcome || null });
      }
      // No processed_at: an earlier attempt failed mid-way. Continue and finish it.
    }
  } catch (err) {
    console.error('payment_events insert failed', err?.message || err);
    return send(res, 500, { error: { code: 'STORE_FAILED', message: 'Could not record the event.' } });
  }

  // 2. Find the order by our app_user_id (fallbacks to original_app_user_id / aliases-free lookup).
  let order = null;
  try {
    const candidates = [...new Set(
      [event.app_user_id, event.original_app_user_id].filter((v) => typeof v === 'string' && v),
    )];
    for (const id of candidates) {
      const rows = await selectService(
        'orders',
        `rc_app_user_id=eq.${encodeURIComponent(id)}&select=*&limit=1`,
      );
      if (rows.length) { order = rows[0]; break; }
    }
  } catch (err) {
    console.error('order lookup failed', err?.message || err);
    return send(res, 500, { error: { code: 'STORE_FAILED', message: 'Could not look up the order.' } });
  }

  // 3. Decide + apply (idempotent, conditional updates).
  const decision = decideEvent(event, order, { allowedEnvironments });
  const orderRef = order?.public_ref || null;
  let outcome = decision.outcome;

  try {
    if (decision.action === 'mark_paid' && order) {
      const txId = short(event.transaction_id, 200);
      const paidPatch = {
        status: 'paid',
        paid_at: nowIso,
        rc_transaction_id: txId,
        rc_original_transaction_id: short(event.original_transaction_id, 200),
        rc_environment: short(event.environment, 20),
        rc_product_id: short(event.product_id, 120),
        rc_store: short(event.store, 40),
        rc_event_id: eventId,
        updated_at: nowIso,
      };
      // If the checkout captured a receipt email, keep it unless the buyer already gave one on /thanks/.
      const attrEmail = event.subscriber_attributes && event.subscriber_attributes['$email'] && event.subscriber_attributes['$email'].value;
      const rcEmail = typeof attrEmail === 'string' ? attrEmail.trim().toLowerCase() : '';
      if (rcEmail && rcEmail.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rcEmail) && !order.customer_email) {
        paidPatch.customer_email = rcEmail;
      }
      const updated = await patchService(
        'orders',
        `id=eq.${encodeURIComponent(order.id)}&status=in.(pending,expired,review)`,
        paidPatch,
        { select: 'id,status,rc_transaction_id' },
      );
      if (!Array.isArray(updated) || updated.length === 0) {
        // Another delivery changed the order between our read and write. Verify it is the same payment.
        const fresh = await selectService(
          'orders',
          `id=eq.${encodeURIComponent(order.id)}&select=id,status,rc_transaction_id&limit=1`,
        );
        const row = fresh[0];
        if (row && PAID_STATUSES.includes(row.status) && txId && String(row.rc_transaction_id) === txId) {
          outcome = 'paid';
        } else {
          outcome = 'paid_not_applied';
        }
      }
    } else if (decision.action === 'mark_refunded' && order) {
      await patchService(
        'orders',
        `id=eq.${encodeURIComponent(order.id)}&status=in.(paid,fulfilling,delivered)`,
        { status: 'refunded', refunded_at: nowIso, updated_at: nowIso },
        { select: false },
      );
    }

    await patchService(
      'payment_events',
      `id=eq.${encodeURIComponent(eventId)}`,
      { processed_at: nowIso, outcome, order_ref: orderRef },
      { select: false },
    );
  } catch (err) {
    console.error('webhook processing failed', err?.message || err);
    return send(res, 500, { error: { code: 'PROCESSING_FAILED', message: 'Could not process the event.' } });
  }

  return send(res, 200, { ok: true, outcome, duplicate: false });
}
