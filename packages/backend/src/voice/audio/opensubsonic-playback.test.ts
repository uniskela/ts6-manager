import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { encrypt } from '../../utils/crypto.js';
import { MSG_UNREACHABLE, setOpenSubsonicFetchForTests, subsonicReference } from './opensubsonic.js';
import { resolveSubsonicPlayback, type OpenSubsonicStore } from './opensubsonic-playback.js';

const password = encrypt('topsecret');

function store(overrides: Partial<OpenSubsonicStore> = {}): OpenSubsonicStore {
  return {
    settings: async () => ({
      enabled: true,
      url: 'http://192.0.2.10:4533',
      username: 'alice',
      password,
      musicFolder: null,
    }),
    reportedPath: async () => null,
    rememberPath: async () => undefined,
    ...overrides,
  };
}

afterEach(() => {
  setOpenSubsonicFetchForTests(null);
});

describe('OpenSubsonic playback', () => {
  it('does nothing while Navidrome is off', async () => {
    const resolved = await resolveSubsonicPlayback(store({
      settings: async () => ({ enabled: false, url: 'http://192.0.2.10:4533', username: 'alice', password, musicFolder: null }),
    }), 1, 'track1');
    assert.equal(resolved, null);
  });

  it('reads a mounted file and does not call the server', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-subsonic-play-'));
    fs.writeFileSync(path.join(root, 'song.mp3'), 'audio');
    let calls = 0;
    setOpenSubsonicFetchForTests(async () => { calls += 1; return new Response('no'); });
    try {
      const resolved = await resolveSubsonicPlayback(store({
        settings: async () => ({
          enabled: true, url: 'http://192.0.2.10:4533', username: 'alice', password, musicFolder: root,
        }),
        reportedPath: async () => 'song.mp3',
      }), 4, 'track1');
      assert.equal(resolved?.remote, false);
      assert.equal(resolved && !resolved.remote ? resolved.input : '', path.join(root, 'song.mp3'));
      assert.equal(calls, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('streams from the saved server when the file is not mounted', async () => {
    setOpenSubsonicFetchForTests(async () => new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1' } }), { status: 200 }));
    const resolved = await resolveSubsonicPlayback(store(), 2, 'track1');
    assert.equal(resolved?.remote, true);
    if (!resolved || !resolved.remote) return;
    const url = new URL(resolved.input);
    assert.equal(url.origin + url.pathname, 'http://192.0.2.10:4533/rest/download');
    assert.equal(url.searchParams.get('id'), 'track1');
    const salt = url.searchParams.get('s')!;
    assert.equal(url.searchParams.get('t'), createHash('md5').update(`topsecret${salt}`).digest('hex'));
    assert.equal(resolved.input.includes('topsecret'), false);
    assert.equal(subsonicReference('track1'), 'subsonic:track1');
  });

  it('says Navidrome is unreachable and does not include the host', async () => {
    setOpenSubsonicFetchForTests(async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    await assert.rejects(
      () => resolveSubsonicPlayback(store(), 3, 'track1'),
      (err: Error) => err.message === MSG_UNREACHABLE && !err.message.includes('192.0.2.10'),
    );
  });

  it('still resolves playback when caching the reported path fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-subsonic-cache-err-'));
    fs.writeFileSync(path.join(root, 'song.mp3'), 'audio');
    setOpenSubsonicFetchForTests(async () => new Response(JSON.stringify({
      'subsonic-response': { status: 'ok', song: { id: 'track1', title: 'Song', path: 'song.mp3' } },
    }), { status: 200 }));
    try {
      const resolved = await resolveSubsonicPlayback(store({
        settings: async () => ({
          enabled: true, url: 'http://192.0.2.10:4533', username: 'alice', password, musicFolder: root,
        }),
        reportedPath: async () => null,
        rememberPath: async () => { throw new Error('SQLITE_BUSY'); },
      }), 5, 'track1');
      assert.equal(resolved?.remote, false);
      assert.equal(resolved && !resolved.remote ? resolved.input : '', path.join(root, 'song.mp3'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
