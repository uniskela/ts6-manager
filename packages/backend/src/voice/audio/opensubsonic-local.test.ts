import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { mapSubsonicPath, resolveLocalFile, validateMusicFolder } from './opensubsonic-local.js';

describe('music folder setting', () => {
  it('accepts an absolute folder and rejects escapes', () => {
    assert.equal(validateMusicFolder(''), null);
    assert.equal(validateMusicFolder('/media/music/'), '/media/music');
    assert.throws(() => validateMusicFolder('music'), /absolute path/);
    assert.throws(() => validateMusicFolder('/media/../etc'), /must not contain/);
    assert.throws(() => validateMusicFolder('/'), /root/);
    assert.throws(() => validateMusicFolder(12), /text/);
  });
});

describe('reported path mapping', () => {
  const folder = '/media/music';

  it('keeps a relative file and an absolute path inside the folder', () => {
    assert.equal(mapSubsonicPath(folder, 'Artist/Song.mp3'), '/media/music/Artist/Song.mp3');
    assert.equal(mapSubsonicPath(folder, '/media/music/Artist/Song.mp3'), '/media/music/Artist/Song.mp3');
  });

  it('rejects paths that leave the folder', () => {
    assert.equal(mapSubsonicPath(folder, '../secret.mp3'), null);
    assert.equal(mapSubsonicPath(folder, '/etc/passwd'), null);
    assert.equal(mapSubsonicPath(folder, '/media/music-other/a.mp3'), null);
    assert.equal(mapSubsonicPath(folder, 'a\0.mp3'), null);
  });

  it('returns a readable file and refuses a symlink that leaves the folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-subsonic-'));
    const music = path.join(root, 'music');
    const outside = path.join(root, 'outside.mp3');
    fs.mkdirSync(music);
    fs.writeFileSync(path.join(music, 'inside.mp3'), 'audio');
    fs.writeFileSync(outside, 'nope');
    fs.symlinkSync(outside, path.join(music, 'escape.mp3'));
    try {
      assert.equal(await resolveLocalFile(music, 'inside.mp3'), path.join(music, 'inside.mp3'));
      assert.equal(await resolveLocalFile(music, 'escape.mp3'), null);
      assert.equal(await resolveLocalFile(music, 'missing.mp3'), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
