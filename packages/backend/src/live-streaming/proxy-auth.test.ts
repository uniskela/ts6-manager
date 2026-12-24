import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { authenticateProxyIp } from './proxy-auth.js';

const secret = randomBytes(32).toString('hex');

describe('Live streaming trusted proxy authentication', () => {
  it('accepts valid IPv4', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '192.0.2.10'),
      '192.0.2.10'
    );
  });

  it('accepts valid IPv6', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '2001:db8::10'),
      '2001:db8::10'
    );
  });

  it('normalizes mapped IPv4', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '::ffff:192.0.2.10'),
      '192.0.2.10'
    );
  });

  it('normalizes uppercase mapped IPv4', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '::FFFF:192.0.2.10'),
      '192.0.2.10'
    );
  });

  it('rejects missing proxy secret', () => {
    assert.equal(
      authenticateProxyIp(secret, undefined, '192.0.2.10'),
      null
    );
  });

  it('rejects incorrect proxy secret', () => {
    const wrong = (secret[0] === 'a' ? 'b' : 'a') + secret.slice(1);
    assert.equal(
      authenticateProxyIp(secret, wrong, '192.0.2.10'),
      null
    );
  });

  it('rejects malformed configured secret', () => {
    assert.equal(
      authenticateProxyIp('z'.repeat(64), 'z'.repeat(64), '192.0.2.10'),
      null
    );
  });

  it('rejects malformed supplied secret', () => {
    assert.equal(
      authenticateProxyIp(secret, 'z'.repeat(64), '192.0.2.10'),
      null
    );
  });

  it('rejects unconfigured proxy secret', () => {
    assert.equal(
      authenticateProxyIp('', '', '192.0.2.10'),
      null
    );
  });

  it('rejects duplicate secret headers', () => {
    assert.equal(
      authenticateProxyIp(secret, `${secret}, ${secret}`, '192.0.2.10'),
      null
    );
  });

  it('rejects missing client IP', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, undefined),
      null
    );
  });

  it('rejects malformed client IP', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '999.999.999.999'),
      null
    );
  });

  it('rejects forwarded address lists', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '192.0.2.10, 192.0.2.20'),
      null
    );
  });

  it('rejects IP addresses containing ports', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '192.0.2.10:443'),
      null
    );
  });

  it('rejects scoped IPv6 addresses', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, 'fe80::1%eth0'),
      null
    );
  });

  it('rejects excessively long IP headers', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, '1'.repeat(4096)),
      null
    );
  });

  it('rejects hostname instead of IP', () => {
    assert.equal(
      authenticateProxyIp(secret, secret, 'manager.example.com'),
      null
    );
  });
});
