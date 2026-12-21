import test from 'node:test';
import assert from 'node:assert/strict';
import { pickVettedAddress } from '../lib/scan.js';
import { canonicalJson, signReport, verifyReport, stripAttestation, attestationFor } from '../lib/attest.js';

const sampleReport = () => ({
  url: 'https://example.com/',
  score: 72,
  grade: 'B',
  checks: [
    { id: 'robots', status: 'pass', pts: 3, detail: 'ok' },
    { id: 'llms', status: 'fail', pts: 0, detail: 'missing /llms.txt' },
  ],
  access: { search: [{ name: 'OAI-SearchBot', allowed: true }], edge: [{ name: 'Claude-SearchBot', reachable: true }] },
  nested: { b: 1, a: { z: 'last', a: 'first' } },
});

test('pickVettedAddress accepts public-only answers and picks the first', () => {
  const out = pickVettedAddress([
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);
  assert.equal(out.address, '93.184.216.34');
  assert.equal(out.family, 4);
  assert.equal(out.records.length, 2);
});

test('pickVettedAddress rejects any answer set that contains a private address', () => {
  for (const privateIp of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.throws(
      () => pickVettedAddress([{ address: '93.184.216.34', family: 4 }, { address: privateIp, family: privateIp.includes(':') ? 6 : 4 }]),
      (err) => err.code === 'URL_NOT_ALLOWED' && err.status === 400,
      privateIp
    );
  }
});

test('pickVettedAddress rejects empty answers as DNS failure and malformed answers as not allowed', () => {
  for (const bad of [[], null, undefined]) {
    assert.throws(
      () => pickVettedAddress(bad),
      (err) => err.code === 'DNS_FAILED' && err.status === 422
    );
  }
  for (const bad of [[{ address: '' }], [{}], [{ address: 123 }]]) {
    assert.throws(
      () => pickVettedAddress(bad),
      (err) => err.code === 'URL_NOT_ALLOWED' && err.status === 400
    );
  }
});

test('canonicalJson ignores object key order but keeps array order', () => {
  const a = { b: 1, a: [3, { y: 2, x: 1 }], c: 'x' };
  const b = { c: 'x', a: [3, { x: 1, y: 2 }], b: 1 };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.notEqual(canonicalJson({ a: [1, 2] }), canonicalJson({ a: [2, 1] }));
});

test('signReport / verifyReport round-trip', () => {
  const secret = 'test-attest-key';
  const report = sampleReport();
  const sig = signReport(report, secret);
  assert.match(sig, /^[a-f0-9]{64}$/);
  assert.equal(verifyReport(report, sig, secret), true);
  // The signed report can carry _attestation; verification ignores that envelope.
  const withAtt = { ...report, _attestation: attestationFor(report, secret) };
  assert.equal(verifyReport(withAtt, withAtt._attestation.sig, secret), true);
  assert.equal(stripAttestation(withAtt)._attestation, undefined);
  assert.equal(Object.keys(stripAttestation(withAtt)).length, Object.keys(report).length);
});

test('verifyReport rejects tampered reports, missing signatures, and wrong keys', () => {
  const secret = 'test-attest-key';
  const report = sampleReport();
  const sig = signReport(report, secret);

  assert.equal(verifyReport({ ...report, score: 100 }, sig, secret), false);
  assert.equal(verifyReport({ ...report, nested: { ...report.nested, a: { z: 'changed', a: 'first' } } }, sig, secret), false);
  assert.equal(verifyReport({ ...report, extra: true }, sig, secret), false);
  assert.equal(verifyReport({ ...report, checks: [{ ...report.checks[0], status: 'fail' }, report.checks[1]] }, sig, secret), false);
  assert.equal(verifyReport(report, '', secret), false);
  assert.equal(verifyReport(report, sig.toUpperCase() + '00', secret), false);
  assert.equal(verifyReport(report, sig, 'other-key'), false);
  assert.equal(verifyReport(report, sig, ''), false);
});

test('verifyReport accepts a JSON round-tripped report with reordered keys', () => {
  const secret = 'test-attest-key';
  const report = sampleReport();
  const sig = signReport(report, secret);
  const reordered = JSON.parse(JSON.stringify({ nested: { a: { a: 'first', z: 'last' }, b: 1 }, access: report.access, checks: report.checks, grade: 'B', score: 72, url: report.url }));
  assert.equal(verifyReport(reordered, sig, secret), true);
});
