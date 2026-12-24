import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateKeyPairSync,
  sign,
  createHash,
} from 'node:crypto';
import { DevicePairing } from './device-pairing.js';

function device() {
  const keys = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const der = keys.publicKey.export({
    type: 'spki',
    format: 'der',
  });

  return {
    publicKey: der.toString('base64url'),
    fingerprint: createHash('sha256').update(der).digest('hex'),
    sign(message: string) {
      return sign('sha256', Buffer.from(message), {
        key: keys.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
    },
  };
}

const binding = {
  uid: 'synthetic-test-user',
  serverConfigId: 1,
  virtualServerId: 1,
  clid: 42,
  channelId: 100,
};

describe('Live streaming device pairing', () => {
  it('creates a valid device fingerprint and challenge', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(c.deviceId, d.fingerprint);
    assert.equal(c.message,
      `ts6-live/pair/v1:${c.deviceId}:${c.requestId}`);
    assert.match(c.code, /^\d{6}$/);
    assert.match(c.requestId, /^[A-Za-z0-9_-]{43}$/);
  });

  it('accepts a valid P256 signature', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId, d.sign(c.message)), true);
  });

  it('rejects a signature from a different device', () => {
    const d = device();
    const attacker = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId,
      attacker.sign(c.message)), false);
  });

  it('rejects a modified challenge', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId,
      d.sign(c.message + ':modified')), false);
  });

  it('rejects malformed signatures', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId, 'invalid'), false);
  });

  it('rejects an unknown request', () => {
    const p = new DevicePairing();
    assert.equal(p.prove('unknown', 'invalid'), false);
  });

  it('rejects replay of a verified signature', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);
    const signature = d.sign(c.message);

    assert.equal(p.prove(c.requestId, signature), true);
    assert.equal(p.prove(c.requestId, signature), false);
  });

  it('invalidates a challenge after failed proof', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId, 'invalid'), false);
    assert.equal(p.prove(c.requestId, d.sign(c.message)), false);
  });

  it('rejects binding before proof verification', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.throws(() => p.bind(c.requestId, binding));
  });

  it('prevents a second binding', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId, d.sign(c.message)), true);
    p.bind(c.requestId, binding);

    assert.throws(() =>
      p.bind(c.requestId, { ...binding, uid: 'another-user' }));
  });

  it('consumes an approval token only once', () => {
    const d = device();
    const p = new DevicePairing();
    const c = p.begin(d.publicKey);

    assert.equal(p.prove(c.requestId, d.sign(c.message)), true);

    const approval = p.bind(c.requestId, binding);

    assert.equal(p.preview(approval.token)?.deviceId, c.deviceId);

    const result = p.consume(approval.token);
    assert.equal(result?.deviceId, c.deviceId);
    assert.deepEqual(result?.binding, binding);

    assert.equal(p.consume(approval.token), null);
    assert.equal(p.preview(approval.token), null);
  });

  it('rejects unknown approval tokens', () => {
    const p = new DevicePairing();

    assert.equal(p.preview('unknown'), null);
    assert.equal(p.consume('unknown'), null);
  });

  it('rejects an expired challenge', () => {
    const originalNow = Date.now;
    let now = originalNow();

    try {
      Date.now = () => now;

      const d = device();
      const p = new DevicePairing();
      const c = p.begin(d.publicKey);

      now += 120_001;

      assert.equal(p.prove(c.requestId, d.sign(c.message)), false);
    } finally {
      Date.now = originalNow;
    }
  });

  it('rejects an expired approval token', () => {
    const originalNow = Date.now;
    let now = originalNow();

    try {
      Date.now = () => now;

      const d = device();
      const p = new DevicePairing();
      const c = p.begin(d.publicKey);

      assert.equal(p.prove(c.requestId, d.sign(c.message)), true);

      const approval = p.bind(c.requestId, binding);

      now += 120_001;

      assert.equal(p.preview(approval.token), null);
      assert.equal(p.consume(approval.token), null);
    } finally {
      Date.now = originalNow;
    }
  });

  it('rejects malformed public keys', () => {
    const p = new DevicePairing();

    assert.throws(() => p.begin('invalid'));
  });

  it('rejects unsupported elliptic curves', () => {
    const p = new DevicePairing();

    const keys = generateKeyPairSync('ec', {
      namedCurve: 'secp384r1',
    });

    const encoded = keys.publicKey.export({
      type: 'spki',
      format: 'der',
    }).toString('base64url');

    assert.throws(() => p.begin(encoded));
  });

  it('limits pending pairing requests to 256', () => {
    const p = new DevicePairing();
    const d = device();

    for (let i = 0; i < 256; i++) {
      p.begin(d.publicKey);
    }

    assert.throws(() => p.begin(d.publicKey), /capacity/i);
  });
});
