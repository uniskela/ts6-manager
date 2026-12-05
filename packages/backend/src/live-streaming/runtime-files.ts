import {
  closeSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const LIVE_RUNTIME_DIR = '/run/ts6-live-firewall';

export function writeRuntimeFile(
  name: 'grant.json' | 'watchdog',
  content: string,
  directoryPath = LIVE_RUNTIME_DIR,
): void {
  if (name !== 'grant.json' && name !== 'watchdog') {
    throw new Error('Invalid runtime file');
  }

  const directory = lstatSync(directoryPath);

  if (
    !directory.isDirectory() ||
    (directory.mode & 0o777) !== 0o700 ||
    (process.getuid !== undefined &&
      directory.uid !== process.getuid())
  ) {
    throw new Error('Unsafe live streaming runtime directory');
  }

  const destination = join(directoryPath, name);
  const temporary = join(
    directoryPath,
    `${name}.${randomBytes(16).toString('hex')}.tmp`,
  );

  const fd = openSync(temporary, 'wx', 0o600);

  let renamed = false;

  try {
    try {
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }

    renameSync(temporary, destination);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        unlinkSync(temporary);
      } catch {
        // Preserve the original failure.
      }
    }
  }
}
