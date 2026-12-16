import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import {
  MSG_TIMEOUT,
  MSG_UNREACHABLE,
  buildAuthParams,
  buildStreamUrl,
  describeNetworkError,
  normalizeBaseUrl,
  ping,
  searchTracks,
  setOpenSubsonicFetchForTests,
  validateSearchQuery,
} from './opensubsonic.js';

const cfg = { url: 'http://nd.example:4533/', username: 'alice', password: 'topsecret' };

afterEach(() => {
  setOpenSubsonicFetchForTests(null);
});

describe('OpenSubsonic URL and token', () => {
  it('normalizes a base URL and rejects secrets in it', () => {
    assert.equal(normalizeBaseUrl('http://nd.example:4533/music/'), 'http://nd.example:4533/music');
    assert.throws(() => normalizeBaseUrl('ftp://nd.example'), /http/);
    assert.throws(() => normalizeBaseUrl('http://alice:secret@nd.example'), /password field/);
    assert.throws(() => normalizeBaseUrl('http://nd.example/a?x=1'), /query/);
  });

  it('builds a download URL with a token and never the password', () => {
    const url = new URL(buildStreamUrl(cfg, 'track1'));
    assert.equal(url.origin + url.pathname, 'http://nd.example:4533/rest/download');
    assert.equal(url.searchParams.get('id'), 'track1');
    assert.equal(url.searchParams.get('u'), 'alice');
    const salt = url.searchParams.get('s')!;
    assert.equal(url.searchParams.get('t'), createHash('md5').update(`topsecret${salt}`).digest('hex'));
    assert.equal(url.toString().includes('topsecret'), false);
    assert.throws(() => buildStreamUrl(cfg, '../etc'), /not valid/);
  });

  it('uses the same token recipe the server expects', () => {
    const params = buildAuthParams('alice', 'topsecret', 'salt');
    assert.equal(params.get('t'), createHash('md5').update('topsecretsalt').digest('hex'));
  });
});

describe('OpenSubsonic search input', () => {
  it('rejects an empty or huge query before any request', () => {
    assert.throws(() => validateSearchQuery('   '), /Enter a search term/);
    assert.throws(() => validateSearchQuery('x'.repeat(201)), /too long/);
    assert.equal(validateSearchQuery('  hello '), 'hello');
  });

  it('reads one song object or a list, and drops an unsafe id', async () => {
    const body = {
      'subsonic-response': {
        status: 'ok',
        searchResult3: {
          song: [
            { id: 'track1', title: 'Song', artist: 'Artist', duration: 12, path: '/media/a.mp3' },
            { id: '../secret', title: 'Bad' },
          ],
        },
      },
    };
    setOpenSubsonicFetchForTests(async () => new Response(JSON.stringify(body), { status: 200 }));
    const tracks = await searchTracks(cfg, 'song');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].title, 'Song');
    assert.equal(tracks[0].path, '/media/a.mp3');
  });
});

describe('OpenSubsonic network errors', () => {
  it('names a timeout or an unreachable server without the host', () => {
    assert.equal(describeNetworkError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), MSG_TIMEOUT);
    assert.equal(describeNetworkError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), MSG_UNREACHABLE);
    assert.equal(MSG_UNREACHABLE.includes('nd.example'), false);
  });

  it('does not follow HTTP redirects from Navidrome', async () => {
    let seenRedirect: RequestRedirect | undefined;
    setOpenSubsonicFetchForTests(async (_input, init) => {
      seenRedirect = init?.redirect;
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } });
    });
    await assert.rejects(() => ping(cfg), /redirected/i);
    assert.equal(seenRedirect, 'manual');
  });
});
