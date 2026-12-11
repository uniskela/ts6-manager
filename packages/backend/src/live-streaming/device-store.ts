import type { PrismaClient } from '../../generated/prisma/index.js';
import type { DeviceBinding } from './device-pairing.js';

export interface RegisteredDevice {
  deviceId: string;
  publicKey: string;
  binding: DeviceBinding;
  createdAt: number;
  revoked: boolean;
}

const storageKey = (deviceId: string) =>
  `ts6_live_device:${deviceId}`;

export async function registerDevice(
  prisma: PrismaClient,
  device: RegisteredDevice,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(device.deviceId)) {
    throw new Error('Invalid device fingerprint');
  }

  // Kein Upsert: Eine bestehende Geräteidentität darf
  // nicht auf eine andere TeamSpeak-UID umgeschrieben werden.
  await prisma.appSetting.create({
    data: {
      key: storageKey(device.deviceId),
      value: JSON.stringify(device),
    },
  });
}

export async function loadDevice(
  prisma: PrismaClient,
  deviceId: string,
): Promise<RegisteredDevice | null> {
  if (!/^[a-f0-9]{64}$/.test(deviceId)) return null;

  const row = await prisma.appSetting.findUnique({
    where: { key: storageKey(deviceId) },
  });

  if (!row) return null;

  try {
    const device = JSON.parse(row.value) as RegisteredDevice;

    if (
      device.deviceId !== deviceId ||
      device.revoked !== false ||
      !device.publicKey ||
      !device.binding?.uid
    ) return null;

    return device;
  } catch {
    return null;
  }
}
