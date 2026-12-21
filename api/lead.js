// api/lead.js — POST /api/lead  { email, site, plan, note, company (honeypot) }
import { insertRow, supabaseConfigured } from '../lib/supabase.js';

const ALLOWED_PLANS = new Set(['fix-pack', 'pro-audit', 'agency-pack', 'monitor']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const WINDOW_MS = 60_000;
const buckets = new Map();

function clientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isLimited(key, limit = 6) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= limit) return true;
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (!v.some((t) => now - t < WINDOW_MS)) buckets.delete(k);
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

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' } });
  }
  if (isLimited('lead:' + clientIp(req))) {
    return send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a minute and try again.' } });
  }
  const body = readBody(req);
  if (!body) return send(res, 400, { error: { code: 'BAD_JSON', message: 'Send a JSON body.' } });

  // Honeypot: real users never fill the hidden "company" field.
  if (typeof body.company === 'string' && body.company.trim() !== '') {
    return send(res, 200, { ok: true });
  }

  const email = String(body.email ?? '').trim().toLowerCase();
  const site = String(body.site ?? '').trim().slice(0, 300);
  const plan = String(body.plan ?? 'fix-pack').trim();
  const note = String(body.note ?? '').trim().slice(0, 1000);

  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return send(res, 400, { error: { code: 'INVALID_EMAIL', message: 'Enter a valid email address so we can reply.' } });
  }
  if (!ALLOWED_PLANS.has(plan)) {
    return send(res, 400, { error: { code: 'INVALID_PLAN', message: 'Choose one of the listed options.' } });
  }
  if (!supabaseConfigured()) {
    return send(res, 503, {
      error: { code: 'NOT_CONFIGURED', message: 'Requests are temporarily unavailable. Please email us directly.' },
    });
  }
  try {
    await insertRow('leads', {
      email,
      site: site || null,
      plan,
      note: note || null,
      source: 'web',
      status: 'new',
      user_agent: String(req.headers?.['user-agent'] || '').slice(0, 300) || null,
      referrer: String(req.headers?.referer || '').slice(0, 300) || null,
    });
    return send(res, 200, { ok: true });
  } catch (err) {
    console.error('lead insert failed', err?.message || err);
    return send(res, 500, { error: { code: 'STORE_FAILED', message: 'Could not save your request. Please try again or email us directly.' } });
  }
}
