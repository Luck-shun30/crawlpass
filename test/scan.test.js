import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp } from '../lib/scan.js';

test('isPrivateIp blocks private, loopback, link-local, CGNAT, and test ranges', () => {
  const blocked = [
    '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1',
    '169.254.169.254', '100.64.0.1', '100.127.255.254', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '192.0.0.8', '192.0.2.5', '198.18.0.1', '198.19.255.1',
    '198.51.100.7', '203.0.113.9', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::127.0.0.1', 'febf::1', 'fec0::1', 'fe80::1%eth0',
    '64:ff9b::7f00:1', '64:ff9b::a00:1', '2002:7f00:1::1', '2001::1',
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, `expected private: ${ip}`);
});

test('isPrivateIp refuses unparseable IPv6 strings', () => {
  for (const ip of ['1::2::3', 'gggg::1', '12345::1', '::ffff:999.1.1.1']) assert.equal(isPrivateIp(ip), true, ip);
});

test('isPrivateIp allows public addresses, including 192.0.66.x', () => {
  const allowed = [
    '8.8.8.8', '1.1.1.1', '192.0.66.20', '192.0.78.24', '172.32.0.1', '172.15.255.255',
    '100.63.255.255', '100.128.0.1', '198.51.99.1', '203.0.114.1', '2606:4700:4700::1111',
    '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '2001:4860:4860::8888', '2002:808:808::1',
  ];
  for (const ip of allowed) assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
});
