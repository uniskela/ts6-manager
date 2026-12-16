import { createHash, randomBytes } from 'node:crypto';

/**
 * OpenSubsonic request token.
 *
 * The protocol defines the token as MD5(password + salt). That digest is not
 * how the password is stored; settings keep it under AES-GCM. This file is
 * excluded from CodeQL in `.github/codeql/codeql-config.yml` because the
 * query treats every fast hash of a password as password storage, and a
 * comment cannot cover that finding.
 */

export function subsonicSalt(): string {
  return randomBytes(8).toString('hex');
}

export function subsonicToken(secret: string, salt: string): string {
  return createHash('md5').update(secret + salt).digest('hex'); // NOSONAR: protocol token, not a stored password hash
}
