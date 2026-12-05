import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export function authenticateProxyIp(
  expectedSecret: string,
  suppliedSecret: unknown,
  clientIp: unknown,
): string | null {
  if (
    !/^[a-f0-9]{64}$/.test(expectedSecret) ||
    typeof suppliedSecret !== 'string' ||
    !/^[a-f0-9]{64}$/.test(suppliedSecret)
  ) return null;

  if (!timingSafeEqual(
    Buffer.from(expectedSecret, 'hex'),
    Buffer.from(suppliedSecret, 'hex'),
  )) return null;

  if (
    typeof clientIp !== 'string' ||
    !clientIp ||
    clientIp.length > 64 ||
    clientIp.includes('%')
  ) return null;

  const normalized = clientIp.replace(/^::ffff:/i, '');

  return isIP(normalized) ? normalized : null;
}
