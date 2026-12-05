import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeRuntimeFile } from './runtime-files.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ts6-runtime-test-'));
  chmodSync(dir, 0o700);

  return {
    dir,
    cleanup: () => rmSync(dir, {
      recursive: true,
      force: true,
    }),
  };
}

test('creates watchdog with restrictive permissions', () => {
  const f = fixture();
  try {
    writeRuntimeFile('watchdog', '1234567890123', f.dir);

    const file = join(f.dir, 'watchdog');

    assert.equal(readFileSync(file, 'utf8'), '1234567890123');
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(f.dir), ['watchdog']);
  } finally {
    f.cleanup();
  }
});

test('atomically replaces existing watchdog', () => {
  const f = fixture();
  try {
    writeRuntimeFile('watchdog', 'old', f.dir);
    writeRuntimeFile('watchdog', 'new', f.dir);

    assert.equal(
      readFileSync(join(f.dir, 'watchdog'), 'utf8'),
      'new',
    );

    assert.deepEqual(readdirSync(f.dir), ['watchdog']);
  } finally {
    f.cleanup();
  }
});

test('writes firewall grant snapshots', () => {
  const f = fixture();
  try {
    writeRuntimeFile('grant.json', 'null', f.dir);

    assert.equal(
      readFileSync(join(f.dir, 'grant.json'), 'utf8'),
      'null',
    );
  } finally {
    f.cleanup();
  }
});

test('rejects publicly writable directories', () => {
  const f = fixture();
  try {
    chmodSync(f.dir, 0o777);

    assert.throws(() => {
      writeRuntimeFile('watchdog', 'test', f.dir);
    }, /Unsafe/);

    assert.deepEqual(readdirSync(f.dir), []);
  } finally {
    f.cleanup();
  }
});

test('rejects missing runtime directories', () => {
  const f = fixture();
  try {
    assert.throws(() => {
      writeRuntimeFile(
        'watchdog',
        'test',
        join(f.dir, 'missing'),
      );
    });
  } finally {
    f.cleanup();
  }
});

test('rejects symlinked runtime directories', () => {
  const f = fixture();
  try {
    const target = join(f.dir, 'target');
    const link = join(f.dir, 'link');

    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, link, 'dir');

    assert.throws(() => {
      writeRuntimeFile('watchdog', 'test', link);
    }, /Unsafe/);

    assert.deepEqual(readdirSync(target), []);
  } finally {
    f.cleanup();
  }
});

test('does not follow a destination symlink', () => {
  const f = fixture();
  try {
    const protectedFile = join(f.dir, 'protected.txt');
    const destination = join(f.dir, 'watchdog');

    writeFileSync(protectedFile, 'unchanged');
    symlinkSync(protectedFile, destination);

    writeRuntimeFile('watchdog', 'new', f.dir);

    assert.equal(
      readFileSync(protectedFile, 'utf8'),
      'unchanged',
    );

    assert.equal(
      readFileSync(destination, 'utf8'),
      'new',
    );

    assert.equal(
      lstatSync(destination).isSymbolicLink(),
      false,
    );
  } finally {
    f.cleanup();
  }
});

test('cleans temporary files after rename failure', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.dir, 'watchdog'), {
      mode: 0o700,
    });

    assert.throws(() => {
      writeRuntimeFile('watchdog', 'test', f.dir);
    });

    assert.deepEqual(readdirSync(f.dir), ['watchdog']);
  } finally {
    f.cleanup();
  }
});

test('rejects invalid destination names', () => {
  const f = fixture();
  try {
    assert.throws(() => {
      writeRuntimeFile(
        '../outside' as 'watchdog',
        'test',
        f.dir,
      );
    }, /Invalid runtime file/);

    assert.deepEqual(readdirSync(f.dir), []);
  } finally {
    f.cleanup();
  }
});
