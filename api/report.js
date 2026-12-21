// api/report.js — shareable scan results.
// POST { report } -> { id }   |   GET ?id=... -> { id, createdAt, report }
import { randomBytes } from 'node:crypto';
import { insertRow, selectRows, supabaseConfigured } from '../lib/supabase.js';
import { verifyReport, stripAttestation } from '../lib/attest.js';

const MAX_PAYLOAD = 90_000;

const buckets = new Map();
function isLimited(key, limit = 12) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < 60_000);
  if (arr.length >= limit) return true;
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (!v.some((t) => now - t < 60000)) buckets.delete(k);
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
  if (!supabaseConfigured()) {
    return send(res, 503, { error: { code: 'NOT_CONFIGURED', message: 'Sharing is temporarily unavailable.' } });
  }

  if (req.method === 'POST') {
    const ip = (req.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
    if (isLimited('report:' + ip)) {
      return send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a minute.' } });
    }
    const body = readBody(req);
    const report = body?.report;
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      return send(res, 400, { error: { code: 'INVALID_REPORT', message: 'Send a scan report from this site.' } });
    }
    // Only accept payloads shaped like a real scan report. The renderer also coerces
    // and escapes every field, so this is the first of two layers.
    let parsedUrl = null;
    if (typeof report.url === 'string' && report.url.length <= 500 && /^https?:\/\/[^\s]+$/i.test(report.url)) {
      try { parsedUrl = new URL(report.url); } catch { parsedUrl = null; }
    }
    const scoreOk = typeof report.score === 'number' && Number.isFinite(report.score) && report.score >= 0 && report.score <= 100;
    const shapeOk =
      Array.isArray(report.checks) && report.checks.length > 0 && report.checks.length <= 80 &&
      Array.isArray(report.categories) && report.categories.length > 0 && report.categories.length <= 12 &&
      Array.isArray(report.priorityFixes) && report.priorityFixes.length <= 30 &&
      !!report.access && typeof report.access === 'object' && !Array.isArray(report.access) &&
      !!report.snippets && typeof report.snippets === 'object' && !Array.isArray(report.snippets) &&
      typeof report.grade === 'string' && report.grade.length <= 2 &&
      typeof report.gradeLabel === 'string' &&
      typeof report.gradeLine === 'string' &&
      typeof report.scannedAt === 'string';
    if (!parsedUrl || !scoreOk || !shapeOk) {
      return send(res, 400, { error: { code: 'INVALID_REPORT', message: 'Send a scan report from this site.' } });
    }
    // Attestation: when REPORT_ATTEST_KEY is configured, only reports signed by
    // /api/scan can be shared. The signature covers the report minus _attestation.
    const attestKey = process.env.REPORT_ATTEST_KEY;
    const att = report._attestation;
    if (attestKey) {
      const sig = att && typeof att === 'object' && !Array.isArray(att) ? att.sig : null;
      const algOk = !att || typeof att !== 'object' || Array.isArray(att) || att.alg === undefined || att.alg === 'HMAC-SHA256';
      if (!sig || typeof sig !== 'string' || !algOk || !verifyReport(report, sig, attestKey)) {
        return send(res, 400, { error: { code: 'INVALID_REPORT', message: 'Send a scan report from this site.' } });
      }
    }
    const cleanReport = stripAttestation(report);
    const payload = JSON.stringify(cleanReport);
    if (payload.length > MAX_PAYLOAD) {
      return send(res, 413, { error: { code: 'TOO_LARGE', message: 'Report is too large to share.' } });
    }
    const host = parsedUrl.hostname.slice(0, 200);
    const id = randomBytes(5).toString('hex');
    try {
      await insertRow('reports', {
        id,
        url: report.url.slice(0, 500),
        host,
        score: Math.round(report.score),
        grade: report.grade.slice(0, 2),
        payload: cleanReport,
      });
      return send(res, 200, { id });
    } catch (err) {
      console.error('report insert failed', err?.message || err);
      return send(res, 500, { error: { code: 'STORE_FAILED', message: 'Could not save the report. Try again.' } });
    }
  }

  if (req.method === 'GET') {
    const id = String((Array.isArray(req.query?.id) ? req.query.id[0] : req.query?.id) || '').trim();
    if (!/^[a-f0-9]{10}$/.test(id)) {
      return send(res, 400, { error: { code: 'INVALID_ID', message: 'Invalid report id.' } });
    }
    try {
      const rows = await selectRows('reports', `id=eq.${id}&select=id,created_at,payload&limit=1`);
      if (!rows.length) return send(res, 404, { error: { code: 'NOT_FOUND', message: 'Report not found.' } });
      const row = rows[0];
      res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=3600');
      return send(res, 200, { id: row.id, createdAt: row.created_at, report: row.payload });
    } catch (err) {
      console.error('report select failed', err?.message || err);
      return send(res, 500, { error: { code: 'LOAD_FAILED', message: 'Could not load the report.' } });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET or POST.' } });
}
