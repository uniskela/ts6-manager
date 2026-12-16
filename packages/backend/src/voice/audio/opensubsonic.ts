import { createHash, randomBytes } from 'node:crypto';

/**
 * OpenSubsonic client for Navidrome: ping, search, track details and a stream URL.
 * Tracks are not copied. Playback reads a mounted file or streams the original.
 *
 * Adapted from pol4rfuchs/ts6-manager (MIT), commits 8ff6163, 8d86ff2, b964b1a and 793ee0a.
 * Copyright (c) pol4rfuchs. See CREDITS.md.
 */

export interface OpenSubsonicConfig {
  url: string;
  username: string;
  password: string;
  requestTimeoutMs?: number;
  /** Where this manager sees the server's music folder. Empty means stream over HTTP. */
  musicFolder?: string | null;
}

/** Prefix of Song.filePath / QueueItem.filePath for an OpenSubsonic track. */
export const SUBSONIC_PATH_PREFIX = 'subsonic:';

const TRACK_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/;

export function subsonicReference(trackId: string): string {
  return `${SUBSONIC_PATH_PREFIX}${assertTrackId(trackId)}`;
}

export function isSubsonicReference(filePath: string): boolean {
  return typeof filePath === 'string' && filePath.startsWith(SUBSONIC_PATH_PREFIX)
    && TRACK_ID.test(filePath.slice(SUBSONIC_PATH_PREFIX.length));
}

export function subsonicTrackId(filePath: string): string {
  if (!isSubsonicReference(filePath)) throw new Error('Not an OpenSubsonic track');
  return filePath.slice(SUBSONIC_PATH_PREFIX.length);
}

export function assertTrackId(raw: unknown): string {
  if (typeof raw !== 'string' || !TRACK_ID.test(raw)) {
    throw new Error('OpenSubsonic track id is not valid');
  }
  return raw;
}

export interface OpenSubsonicTrack {
  id: string;
  title: string;
  artist: string | null;
  album: string | null;
  duration: number | null;
  suffix: string | null;
  size: number | null;
  /** Path the server reports. Tags invent one unless the player reports real paths. */
  path: string | null;
}

const API_VERSION = '1.16.1';
const CLIENT_NAME = 'ts6-manager';

export const MSG_UNREACHABLE = 'Navidrome is not reachable. Check the URL and that the server is running.';
export const MSG_TIMEOUT = 'Navidrome did not answer in time.';
export const MSG_NOT_CONFIGURED = 'Navidrome is not configured, so this track cannot be played';
export const MSG_NO_AUDIO = 'Navidrome did not deliver the track. Check that Navidrome is running and its settings are correct.';

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/** User-facing text. A message that already names Navidrome is not prefixed again. */
export function navidromeErrorText(message: string): string {
  return /^navidrome\b/i.test(message) ? message : `Navidrome: ${message}`;
}

function errorName(err: unknown): string {
  return err && typeof err === 'object' && 'name' in err && typeof err.name === 'string' ? err.name : '';
}

function errorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const direct = 'code' in err && typeof err.code === 'string' ? err.code : '';
  const cause = 'cause' in err ? err.cause : undefined;
  const nested = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
  return nested || direct;
}

/**
 * A fetch failure becomes a short message. The text never includes the host,
 * the URL or a credential.
 */
export function describeNetworkError(err: unknown): string {
  const name = errorName(err);
  if (name === 'TimeoutError' || name === 'AbortError' || TIMEOUT_CODES.has(errorCode(err))) return MSG_TIMEOUT;
  return MSG_UNREACHABLE;
}

/** Strip any trailing forward slashes without regex backtracking. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/** http(s) origin plus an optional base path. No userinfo, query or fragment. */
export function normalizeBaseUrl(raw: string): string {
  const text = String(raw ?? '').trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('Navidrome URL must start with http:// or https://');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Navidrome URL must start with http:// or https://');
  }
  if (url.username || url.password) {
    throw new Error('Put the Navidrome password in the password field, not in the URL');
  }
  if (url.search || url.hash) {
    throw new Error('Navidrome URL must not include a query or fragment');
  }
  if (url.pathname.split('/').includes('..')) {
    throw new Error('Navidrome URL must not contain ".."');
  }
  const path = stripTrailingSlashes(url.pathname);
  return `${url.origin}${path}`;
}

export function buildAuthParams(username: string, password: string, salt = randomBytes(8).toString('hex')): URLSearchParams {
  // The OpenSubsonic token is defined as MD5(password + salt). The password is stored with AES-GCM, not this hash.
  const token = createHash('md5').update(password + salt).digest('hex'); // NOSONAR: protocol token, not a stored password hash
  return new URLSearchParams({ u: username, t: token, s: salt, v: API_VERSION, c: CLIENT_NAME, f: 'json' });
}

function buildUrl(cfg: OpenSubsonicConfig, endpoint: string, extra: Record<string, string> = {}): string {
  const params = buildAuthParams(cfg.username, cfg.password);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `${normalizeBaseUrl(cfg.url)}/rest/${endpoint}?${params.toString()}`;
}

let fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** Tests replace the HTTP client. Production uses global fetch. */
export function setOpenSubsonicFetchForTests(fn: typeof fetch | null): void {
  fetchImpl = fn ?? ((input, init) => globalThis.fetch(input, init));
}

async function request(url: string, timeoutMs: number): Promise<Response> {
  try {
    return await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  } catch (err) {
    throw new Error(describeNetworkError(err), { cause: err });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asList(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  return isRecord(value) ? [value] : [];
}

async function call(cfg: OpenSubsonicConfig, endpoint: string, extra: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const res = await request(buildUrl(cfg, endpoint, extra), cfg.requestTimeoutMs ?? 15_000);
  if (res.status >= 300 && res.status < 400) {
    throw new Error('Navidrome redirected the request. Save the final server URL instead.');
  }
  if (!res.ok) throw new Error(`Navidrome answered HTTP ${res.status}`);
  const body: unknown = await res.json().catch(() => null);
  const sr = isRecord(body) ? body['subsonic-response'] : null;
  if (!isRecord(sr)) throw new Error('Not a Subsonic response (check the URL)');
  if (sr.status !== 'ok') {
    const error = isRecord(sr.error) ? sr.error : {};
    const message = typeof error.message === 'string' ? error.message : '';
    const code = typeof error.code === 'number' ? String(error.code) : '';
    throw new Error(message || `Subsonic error ${code}`.trim());
  }
  return sr;
}

export async function ping(cfg: OpenSubsonicConfig): Promise<{ version: string; serverVersion: string | null }> {
  const sr = await call(cfg, 'ping');
  return {
    version: typeof sr.version === 'string' ? sr.version : '',
    serverVersion: typeof sr.serverVersion === 'string' ? sr.serverVersion : null,
  };
}

export const MAX_SEARCH_QUERY_LENGTH = 200;
export const MAX_SEARCH_RESULTS = 50;

/**
 * Navidrome treats an empty search3 query as "the whole library". Reject blank
 * and overlong input before any request is made.
 */
export function validateSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Search term must be text');
  const query = raw.trim();
  if (!query) throw new Error('Enter a search term');
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new Error(`Search term is too long (at most ${MAX_SEARCH_QUERY_LENGTH} characters)`);
  }
  return query;
}

function readTrack(song: Record<string, unknown>): OpenSubsonicTrack | null {
  if (typeof song.id !== 'string' && typeof song.id !== 'number') return null;
  const id = String(song.id);
  if (!TRACK_ID.test(id)) return null;
  return {
    id,
    title: typeof song.title === 'string' && song.title ? song.title : id,
    artist: typeof song.artist === 'string' && song.artist ? song.artist : null,
    album: typeof song.album === 'string' && song.album ? song.album : null,
    duration: typeof song.duration === 'number' ? song.duration : null,
    suffix: typeof song.suffix === 'string' && song.suffix ? song.suffix : null,
    size: typeof song.size === 'number' ? song.size : null,
    path: typeof song.path === 'string' && song.path ? song.path : null,
  };
}

export async function searchTracks(cfg: OpenSubsonicConfig, rawQuery: string, count = 20): Promise<OpenSubsonicTrack[]> {
  const query = validateSearchQuery(rawQuery);
  const sr = await call(cfg, 'search3', {
    query,
    songCount: String(Math.min(Math.max(count, 1), MAX_SEARCH_RESULTS)),
    artistCount: '0',
    albumCount: '0',
  });
  const result = isRecord(sr.searchResult3) ? sr.searchResult3.song : undefined;
  return asList(result).map(readTrack).filter((track): track is OpenSubsonicTrack => track !== null);
}

export async function getTrack(cfg: OpenSubsonicConfig, id: string): Promise<OpenSubsonicTrack> {
  const sr = await call(cfg, 'getSong', { id: assertTrackId(id) });
  const track = isRecord(sr.song) ? readTrack(sr.song) : null;
  if (!track) throw new Error('Track not found');
  return track;
}

/**
 * URL of the original file. It carries the user name and the Subsonic token,
 * never the password. Do not log it.
 */
export function buildStreamUrl(cfg: OpenSubsonicConfig, trackId: string): string {
  return buildUrl(cfg, 'download', { id: assertTrackId(trackId) });
}
