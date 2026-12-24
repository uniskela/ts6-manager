import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaClient } from '../../generated/prisma/index.js';
import {
  registerDevice,
  loadDevice,
  type RegisteredDevice,
} from './device-store.js';

function database() {
  const rows = new Map<string, string>();

  const prisma = {
    appSetting: {
      async create({ data }: {
        data: { key: string; value: string }
      }) {
        if (rows.has(data.key)) {
          throw new Error('Duplicate device');
        }

        rows.set(data.key, data.value);
      },

      async findUnique({ where }: {
        where: { key: string }
      }) {
        const value = rows.get(where.key);
        return value === undefined ? null : { value };
      },
    },
  } as unknown as PrismaClient;

  return { prisma, rows };
}

function device(): RegisteredDevice {
  return {
    deviceId: 'a'.repeat(64),
    publicKey: 'synthetic-public-key',
    binding: {
      uid: 'synthetic-user',
      serverConfigId: 1,
      virtualServerId: 1,
      clid: 42,
      channelId: 100,
    },
    createdAt: Date.now(),
    revoked: false,
  };
}

describe('Live streaming device store', () => {
  it('registers and loads a device', async () => {
    const { prisma } = database();
    const d = device();

    await registerDevice(prisma, d);
    assert.deepEqual(await loadDevice(prisma, d.deviceId), d);
  });

  it('prevents overwriting an existing device binding', async () => {
    const { prisma } = database();
    const d = device();

    await registerDevice(prisma, d);

    await assert.rejects(() => registerDevice(prisma, {
      ...d,
      binding: { ...d.binding, uid: 'another-user' },
    }));

    assert.deepEqual(await loadDevice(prisma, d.deviceId), d);
  });

  it('rejects invalid fingerprints on registration', async () => {
    const { prisma } = database();

    await assert.rejects(() =>
      registerDevice(prisma, { ...device(), deviceId: 'invalid' }));
  });

  it('rejects invalid fingerprints on lookup', async () => {
    const { prisma } = database();

    assert.equal(await loadDevice(prisma, 'invalid'), null);
  });

  it('rejects revoked devices', async () => {
    const { prisma } = database();
    const d = { ...device(), revoked: true };

    await registerDevice(prisma, d);
    assert.equal(await loadDevice(prisma, d.deviceId), null);
  });

  it('rejects unknown devices', async () => {
    const { prisma } = database();

    assert.equal(await loadDevice(prisma, 'b'.repeat(64)), null);
  });

  it('rejects corrupted stored JSON', async () => {
    const { prisma, rows } = database();
    const d = device();

    rows.set(`ts6_live_device:${d.deviceId}`, 'invalid-json');

    assert.equal(await loadDevice(prisma, d.deviceId), null);
  });

  it('rejects a mismatched stored fingerprint', async () => {
    const { prisma, rows } = database();
    const d = device();

    rows.set(`ts6_live_device:${d.deviceId}`, JSON.stringify({
      ...d,
      deviceId: 'b'.repeat(64),
    }));

    assert.equal(await loadDevice(prisma, d.deviceId), null);
  });

  it('rejects devices without a bound identity', async () => {
    const { prisma, rows } = database();
    const d = device();

    rows.set(`ts6_live_device:${d.deviceId}`, JSON.stringify({
      ...d,
      binding: null,
    }));

    assert.equal(await loadDevice(prisma, d.deviceId), null);
  });
});
