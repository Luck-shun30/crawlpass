// lib/attest.js — server attestation for scan reports.
// When REPORT_ATTEST_KEY is set, /api/scan signs the report and /api/report only
// accepts reports whose signature verifies. This stops forged "score 100" share links.
import { createHmac, timingSafeEqual } from 'node:crypto';

// Deterministic JSON: object keys sorted at every level, arrays kept in order.
// Two reports with the same content produce the same string regardless of key order.
export function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return '[' + value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']';
  }
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return 'null';
}

// Copy of a report without the attestation envelope (the part that gets signed and stored).
export function stripAttestation(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return report;
  const { _attestation, ...rest } = report;
  return rest;
}

export function signReport(report, secret) {
  if (typeof secret !== 'string' || !secret) throw new Error('signReport requires a secret');
  return createHmac('sha256', secret).update(canonicalJson(stripAttestation(report))).digest('hex');
}

export function verifyReport(report, sig, secret) {
  if (typeof secret !== 'string' || !secret) return false;
  if (typeof sig !== 'string' || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  const expected = signReport(report, secret);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(sig.toLowerCase(), 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function attestationFor(report, secret) {
  return { alg: 'HMAC-SHA256', sig: signReport(report, secret) };
}
