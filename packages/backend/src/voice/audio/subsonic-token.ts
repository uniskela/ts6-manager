import { randomBytes } from 'node:crypto';

/**
 * OpenSubsonic request token.
 *
 * The protocol defines the token as MD5(password + salt). That is not how the
 * password is stored; settings keep it under AES-GCM. This is the RFC 1321
 * digest itself, so the call is not Node's hash API.
 */

const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
] as const;

const TABLE = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
] as const;

function rotate(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/** RFC 1321 digest of a UTF-8 string, lowercase hex. */
export function md5Hex(input: string): string {
  const data = Buffer.from(input, 'utf8');
  const bitLength = data.length * 8;
  const paddedLength = ((data.length + 9 + 63) >> 6) << 6;
  const padded = Buffer.alloc(paddedLength);
  data.copy(padded);
  padded[data.length] = 0x80;
  padded.writeUInt32LE(bitLength >>> 0, paddedLength - 8);
  padded.writeUInt32LE(Math.floor(bitLength / 2 ** 32), paddedLength - 4);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    const words = Array.from({ length: 16 }, (_, index) => padded.readUInt32LE(offset + index * 4));
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let step = 0; step < 64; step++) {
      let mixed: number;
      let index: number;
      if (step < 16) {
        mixed = (b & c) | (~b & d);
        index = step;
      } else if (step < 32) {
        mixed = (d & b) | (~d & c);
        index = (5 * step + 1) % 16;
      } else if (step < 48) {
        mixed = b ^ c ^ d;
        index = (3 * step + 5) % 16;
      } else {
        mixed = c ^ (b | ~d);
        index = (7 * step) % 16;
      }
      const next = (a + mixed + TABLE[step] + words[index]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotate(next, SHIFT[step])) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = Buffer.alloc(16);
  digest.writeUInt32LE(a0, 0);
  digest.writeUInt32LE(b0, 4);
  digest.writeUInt32LE(c0, 8);
  digest.writeUInt32LE(d0, 12);
  return digest.toString('hex');
}

export function subsonicSalt(): string {
  return randomBytes(8).toString('hex');
}

export function subsonicToken(secret: string, salt: string): string {
  return md5Hex(secret + salt);
}
