// TS6_LOCAL_READINESS_V2
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

let active = false;

const WORKER = String.raw`
const fs = require('node:fs');
const path = require('node:path');

const source = process.argv[1];
const bytes = Number(process.argv[2]);
const rel = source.slice('media://'.length);

if (
  !source.startsWith('media://') ||
  !rel ||
  /[\x00-\x1f\x7f\\]/.test(rel) ||
  rel.split('/').some(p => !p || p === '.' || p === '..') ||
  !/\.(mkv|mp4|avi|mov|webm|m4v)$/i.test(rel)
) {
  throw new Error('Invalid local media source');
}

if (!process.env.LOCAL_VIDEO_ROOT) {
  throw new Error('LOCAL_VIDEO_ROOT not configured');
}

const root = fs.realpathSync(process.env.LOCAL_VIDEO_ROOT);
const file = fs.realpathSync(path.join(root, rel));
const relative = path.relative(root, file);

if (
  relative === '..' ||
  relative.startsWith('..' + path.sep) ||
  path.isAbsolute(relative) ||
  !fs.statSync(file).isFile()
) {
  throw new Error('Invalid media path');
}

const fd = fs.openSync(file, 'r');
const started = Date.now();
const buffer = Buffer.allocUnsafe(1024 * 1024);
let total = 0;

try {
  while (total < bytes) {
    const n = fs.readSync(
      fd, buffer, 0,
      Math.min(buffer.length, bytes - total),
      null
    );

    if (n === 0) break;

    if (total === 0) {
      console.log('FIRST_BYTE_MS=' + (Date.now() - started));
    }

    total += n;
  }

  if (total === 0) throw new Error('Empty media file');

  console.log('READY_BYTES=' + total);
} finally {
  fs.closeSync(fd);
}
`;

function envInt(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(process.env[key] ?? fallback);
  return Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.trunc(value)))
    : fallback;
}

export async function prepareLocalFile(
  source: string,
  signal: AbortSignal,
): Promise<void> {
  if (
    !source.startsWith('media://') ||
    process.env.LOCAL_FILE_PRELOAD_ENABLED === 'false'
  ) return;

  const bytes = envInt(
    'LOCAL_FILE_PRELOAD_BYTES',
    32 * 1024 * 1024,
    1024,
    128 * 1024 * 1024,
  );

  const timeout = envInt(
    'LOCAL_FILE_PRELOAD_TIMEOUT_MS',
    300_000,
    5_000,
    600_000,
  );

  const started = Date.now();
  const deadline = started + timeout;

  while (active) {
    signal.throwIfAborted();

    if (Date.now() >= deadline) {
      throw new Error('Local media preparation queue timeout');
    }

    await sleep(200, undefined, { signal });
  }

  signal.throwIfAborted();

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error('Local media preparation timeout');
  }

  active = true;

  console.log('[LocalMedia V2] PREPARING');

  await new Promise<void>((resolve, reject) => {
    let proc: ReturnType<typeof spawn>;

    try {
      proc = spawn(
        process.execPath,
        ['-e', WORKER, source, String(bytes)],
        {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error) {
      active = false;
      reject(error);
      return;
    }

    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);

      if (error) reject(error);
      else resolve();
    };

    const abort = () => {
      try { proc.kill('SIGKILL'); } catch { }
      finish(new Error('Local media preparation cancelled'));
    };

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { }
      finish(new Error('Local media preparation timeout'));
    }, remaining);

    signal.addEventListener('abort', abort, { once: true });

    proc.stdout?.on('data', chunk => {
      if (stdout.length < 8192) stdout += chunk.toString();
    });

    proc.stderr?.on('data', chunk => {
      if (stderr.length < 8192) stderr += chunk.toString();
    });

    proc.on('error', error => finish(error));

    proc.on('close', code => {
      // Do not release the global slot before the worker has exited.
      active = false;

      if (settled) return;

      if (code !== 0 || !stdout.includes('READY_BYTES=')) {
        finish(new Error(
          'Local media read failed: ' +
          (stderr.trim().slice(0, 500) || String(code))
        ));
        return;
      }

      console.log(
        '[LocalMedia V2] READY elapsed=' +
        (Date.now() - started) + 'ms ' +
        stdout.trim().replace(/\s+/g, ' ')
      );

      finish();
    });

    if (signal.aborted) abort();
  });
}
