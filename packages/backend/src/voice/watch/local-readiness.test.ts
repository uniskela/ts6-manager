import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareLocalFile } from './local-readiness.js';

test('LocalMedia readiness regression tests', async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'local-readiness-')
  );

  const previous = process.env.LOCAL_VIDEO_ROOT;
  const previousEnabled = process.env.LOCAL_FILE_PRELOAD_ENABLED;

  process.env.LOCAL_VIDEO_ROOT = root;
  process.env.LOCAL_FILE_PRELOAD_ENABLED = 'true';

  try {
    await fs.writeFile(
      path.join(root, 'test.mkv'),
      Buffer.alloc(1024 * 1024, 1)
    );

    await fs.writeFile(
      path.join(root, 'empty.mkv'),
      Buffer.alloc(0)
    );

    await t.test('readable local file succeeds', async () => {
      await prepareLocalFile(
        'media://test.mkv',
        new AbortController().signal
      );
    });

    await t.test('missing file rejected', async () => {
      await assert.rejects(prepareLocalFile(
        'media://missing.mkv',
        new AbortController().signal
      ));
    });

    await t.test('empty file rejected', async () => {
      await assert.rejects(prepareLocalFile(
        'media://empty.mkv',
        new AbortController().signal
      ));
    });

    await t.test('path traversal rejected', async () => {
      await assert.rejects(prepareLocalFile(
        'media://../test.mkv',
        new AbortController().signal
      ));
    });

    await t.test('invalid extension rejected', async () => {
      await assert.rejects(prepareLocalFile(
        'media://test.txt',
        new AbortController().signal
      ));
    });

    await t.test('remote source bypassed', async () => {
      await prepareLocalFile(
        'https://example.com/live.m3u8',
        new AbortController().signal
      );
    });

    await t.test('already aborted request rejected', async () => {
      const controller = new AbortController();
      controller.abort();

      await assert.rejects(prepareLocalFile(
        'media://test.mkv',
        controller.signal
      ));
    });

    await t.test('active request can be cancelled', async () => {
      const controller = new AbortController();

      const pending = prepareLocalFile(
        'media://test.mkv',
        controller.signal
      );

      controller.abort();

      await assert.rejects(pending);
    });

    await t.test('preparation works again after cancellation', async () => {
      await prepareLocalFile(
        'media://test.mkv',
        new AbortController().signal
      );
    });

  } finally {
    if (previous === undefined) {
      delete process.env.LOCAL_VIDEO_ROOT;
    } else {
      process.env.LOCAL_VIDEO_ROOT = previous;
    }

    if (previousEnabled === undefined) {
      delete process.env.LOCAL_FILE_PRELOAD_ENABLED;
    } else {
      process.env.LOCAL_FILE_PRELOAD_ENABLED = previousEnabled;
    }

    await fs.rm(root, { recursive: true, force: true });
  }
});
