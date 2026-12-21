// api/scan.js — GET /api/scan?url=example.com
import { scanSite, ScanError } from '../lib/scan.js';
import { insertRow } from '../lib/supabase.js';
import { attestationFor } from '../lib/attest.js';

const WINDOW_MS = 60_000;
const LIMIT = 30;
const buckets = new Map();

function clientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isLimited(key, limit = LIMIT) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= limit) {
    buckets.set(key, arr);
    return true;
  }
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) {
      if (!v.length || now - v[v.length - 1] > WINDOW_MS) buckets.delete(k);
    }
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
  const ip = clientIp(req);
  if (isLimited('scan:' + ip)) {
    return send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many scans from this address. Wait a minute and try again.' } });
  }
  const raw = Array.isArray(req.query?.url) ? req.query.url[0] : req.query?.url;
  if (!raw || !String(raw).trim()) {
    return send(res, 400, { error: { code: 'MISSING_URL', message: 'Add ?url=yourdomain.com to the request.' } });
  }
  try {
    const report = await scanSite(String(raw));
    // Fire-and-forget usage metric. Never blocks or fails the scan.
    insertRow('scans', {
      host: new URL(report.url).hostname.slice(0, 200),
      url: report.url.slice(0, 500),
      score: report.score,
      grade: report.grade,
      duration_ms: report.elapsedMs,
    }).catch(() => {});
    // Server attestation: lets /api/report reject forged share payloads later.
    const attestKey = process.env.REPORT_ATTEST_KEY;
    if (attestKey) report._attestation = attestationFor(report, attestKey);
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
    return send(res, 200, report);
  } catch (err) {
    if (err instanceof ScanError) {
      return send(res, err.status, { error: { code: err.code, message: err.message } });
    }
    console.error('scan failed', err);
    return send(res, 500, { error: { code: 'INTERNAL', message: 'Something went wrong during the scan. Try again in a moment.' } });
  }
}

export const config = { maxDuration: 30 };
