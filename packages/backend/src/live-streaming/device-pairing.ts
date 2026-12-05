import {
  createHash,
  createPublicKey,
  randomBytes,
  randomInt,
  verify,
  type KeyObject,
} from 'node:crypto';

const TTL = 120_000;
const MAX_PENDING = 256;

const randomToken = () => randomBytes(32).toString('base64url');

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export interface DeviceBinding {
  uid: string;
  serverConfigId: number;
  virtualServerId: number;
  clid: number;
  channelId: number;
}

interface PendingDevice {
  deviceId: string;
  publicKey: string;
  key: KeyObject;
  message: string;
  code: string;
  expiresAt: number;
  proofVerified: boolean;
  binding?: DeviceBinding;
  approvalHash?: string;
}

export class DevicePairing {
  private pending = new Map<string, PendingDevice>();

  private prune(): void {
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= Date.now()) {
        this.pending.delete(id);
      }
    }
  }

  begin(encodedKey: string) {
    this.prune();

    if (this.pending.size >= MAX_PENDING) {
      throw new Error('Pairing capacity reached');
    }

    if (!/^[A-Za-z0-9_-]{1,256}$/.test(encodedKey)) {
      throw new Error('Invalid public key');
    }

    const key = createPublicKey({
      key: Buffer.from(encodedKey, 'base64url'),
      type: 'spki',
      format: 'der',
    });

    if (
      key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      throw new Error('Unsupported device key');
    }

    const der = key.export({
      type: 'spki',
      format: 'der',
    });

    const publicKey = der.toString('base64url');
    const deviceId = createHash('sha256').update(der).digest('hex');

    const requestId = randomToken();
    const code = randomInt(0, 1000000).toString().padStart(6, '0');

    const message =
      `ts6-live/pair/v1:${deviceId}:${requestId}`;

    this.pending.set(hash(requestId), {
      deviceId,
      publicKey,
      key,
      message,
      code,
      expiresAt: Date.now() + TTL,
      proofVerified: false,
    });

    return { requestId, message, code, deviceId };
  }

  prove(requestId: string, signature: string): boolean {
    this.prune();

    const id = hash(requestId);
    const entry = this.pending.get(id);

    if (!entry || entry.proofVerified) return false;

    let valid = false;

    try {
      valid =
        /^[A-Za-z0-9_-]{86}$/.test(signature) &&
        verify(
          'sha256',
          Buffer.from(entry.message, 'utf8'),
          { key: entry.key, dsaEncoding: 'ieee-p1363' },
          Buffer.from(signature, 'base64url'),
        );
    } catch {
      valid = false;
    }

    if (!valid) {
      this.pending.delete(id);
      return false;
    }

    entry.proofVerified = true;
    return true;
  }

  bind(requestId: string, binding: DeviceBinding) {
    this.prune();

    const entry = this.pending.get(hash(requestId));

    if (!entry?.proofVerified || entry.binding) {
      throw new Error('Invalid pairing request');
    }

    const token = randomToken();

    entry.binding = { ...binding };
    entry.approvalHash = hash(token);

    return { token, code: entry.code };
  }

  preview(token: string) {
    this.prune();

    for (const entry of this.pending.values()) {
      if (entry.approvalHash === hash(token) && entry.binding) {
        return {
          code: entry.code,
          deviceId: entry.deviceId,
          expiresAt: entry.expiresAt,
        };
      }
    }

    return null;
  }

  consume(token: string) {
    this.prune();

    for (const [id, entry] of this.pending) {
      if (
        entry.approvalHash !== hash(token) ||
        !entry.binding ||
        !entry.proofVerified
      ) continue;

      // Atomarer Einmalverbrauch innerhalb eines Backend-Prozesses.
      this.pending.delete(id);

      return {
        deviceId: entry.deviceId,
        publicKey: entry.publicKey,
        binding: { ...entry.binding },
        expiresAt: entry.expiresAt,
      };
    }

    return null;
  }
}
