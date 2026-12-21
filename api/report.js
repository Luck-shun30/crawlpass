// api/report.js — shareable scan results.
// POST { report } -> { id }   |   GET ?id=... -> { id, createdAt, report }
import { randomBytes } from 'node:crypto';
import { insertRow, selectRows, supabaseConfigured } from '../lib/supabase.js';

const MAX_PAYLOAD = 90_000;

const buckets = new Map();
function isLimited(key, limit = 12) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < 60_000);
  if (arr.length >= limit) return true;
  arr.push(now);
  buckets.set(key, arr);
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
    if (!report || typeof report !== 'object' || typeof report.url !== 'string' || typeof report.score !== 'number' || !Array.isArray(report.checks)) {
      return send(res, 400, { error: { code: 'INVALID_REPORT', message: 'Send a scan report from this site.' } });
    }
    const payload = JSON.stringify(report);
    if (payload.length > MAX_PAYLOAD) {
      return send(res, 413, { error: { code: 'TOO_LARGE', message: 'Report is too large to share.' } });
    }
    let host = '';
    try { host = new URL(report.url).hostname.slice(0, 200); } catch { /* ignore */ }
    const id = randomBytes(5).toString('hex');
    try {
      await insertRow('reports', {
        id,
        url: report.url.slice(0, 500),
        host,
        score: Math.max(0, Math.min(100, Math.round(report.score))),
        grade: String(report.grade || '').slice(0, 2),
        payload: report,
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
