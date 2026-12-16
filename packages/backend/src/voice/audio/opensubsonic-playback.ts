import { parseLocalHostAllowlist, validateUrl, type LocalHostAllowlist } from '../../utils/url-validator.js';
import { decrypt } from '../../utils/crypto.js';
import { resolveLocalFile } from './opensubsonic-local.js';
import {
  MSG_NOT_CONFIGURED,
  MSG_UNREACHABLE,
  buildStreamUrl,
  getTrack,
  navidromeErrorText,
  ping,
  stripTrailingSlashes,
  subsonicReference,
  type OpenSubsonicConfig,
} from './opensubsonic.js';

/**
 * Decide how an OpenSubsonic track is read: a file in the mounted music folder
 * when that file is inside the folder, otherwise the stream URL of the saved server.
 *
 * Adapted from pol4rfuchs/ts6-manager (MIT), commits 8d86ff2 and b964b1a.
 * Copyright (c) pol4rfuchs. See CREDITS.md.
 */

export interface OpenSubsonicSettingsRow {
  enabled: boolean;
  url: string | null;
  username: string | null;
  password: string | null;
  musicFolder: string | null;
}

export interface OpenSubsonicStore {
  settings(serverConfigId: number): Promise<OpenSubsonicSettingsRow | null>;
  reportedPath(serverConfigId: number, reference: string): Promise<string | null>;
  rememberPath(serverConfigId: number, reference: string, reported: string): Promise<void>;
}

export type SubsonicPlayback =
  | { input: string; remote: false }
  | { input: string; remote: true; localAllowlist: LocalHostAllowlist };

/** Saved URL, user and password, whether or not playback is enabled. */
export function credentialsFromRow(row: OpenSubsonicSettingsRow | null): OpenSubsonicConfig | null {
  if (!row?.url || !row.username || !row.password) return null;
  let password: string;
  try {
    password = decrypt(row.password);
  } catch {
    throw new Error('Navidrome settings could not be read. Save the password again.');
  }
  return { url: row.url, username: row.username, password, musicFolder: row.musicFolder };
}

/** Playback config. Null while Navidrome is off or incomplete. */
export function configFromRow(row: OpenSubsonicSettingsRow | null): OpenSubsonicConfig | null {
  if (!row?.enabled) return null;
  return credentialsFromRow(row);
}

export function allowlistForBaseUrl(base: string): LocalHostAllowlist {
  const host = new URL(base).hostname.replace(/^\[|\]$/g, '');
  const { allowlist, invalid } = parseLocalHostAllowlist([host]);
  if (invalid.length > 0 || allowlist.isEmpty) {
    throw new Error('Navidrome URL is not allowed. Loopback, link-local and metadata addresses stay blocked.');
  }
  return allowlist;
}

function sameServer(base: string, stream: string): boolean {
  const saved = new URL(base);
  const next = new URL(stream);
  const savedPath = stripTrailingSlashes(saved.pathname);
  return next.origin === saved.origin && next.pathname === `${savedPath}/rest/download`;
}

async function fetchReportedPath(cfg: OpenSubsonicConfig, trackId: string): Promise<string | null> {
  try {
    const localAllowlist = allowlistForBaseUrl(cfg.url);
    const check = await validateUrl(cfg.url, { allowedProtocols: ['http:', 'https:'], localAllowlist });
    if (!check.valid) return null;
    const track = await getTrack({ ...cfg, requestTimeoutMs: 5_000 }, trackId);
    return track.path;
  } catch {
    return null;
  }
}

async function rememberReportedPath(
  store: OpenSubsonicStore,
  serverConfigId: number,
  reference: string,
  reported: string,
): Promise<void> {
  try {
    await store.rememberPath(serverConfigId, reference, reported);
  } catch {
    // Caching the reported path is best-effort and must not abort playback.
  }
}

async function resolveMountedFile(
  store: OpenSubsonicStore,
  cfg: OpenSubsonicConfig,
  serverConfigId: number,
  trackId: string,
  reference: string,
): Promise<string | null> {
  if (!cfg.musicFolder) return null;
  let reported = await store.reportedPath(serverConfigId, reference);
  if (!reported) {
    reported = await fetchReportedPath(cfg, trackId);
    if (reported) await rememberReportedPath(store, serverConfigId, reference, reported);
  }
  return resolveLocalFile(cfg.musicFolder, reported);
}

/**
 * Null when Navidrome is off or incomplete. Throws a message safe to show when
 * the saved server cannot be used. The returned URL is not logged by this function.
 */
export async function resolveSubsonicPlayback(
  store: OpenSubsonicStore,
  serverConfigId: number,
  trackId: string,
): Promise<SubsonicPlayback | null> {
  const cfg = configFromRow(await store.settings(serverConfigId));
  if (!cfg) return null;
  const reference = subsonicReference(trackId);

  const local = await resolveMountedFile(store, cfg, serverConfigId, trackId, reference);
  if (local) return { input: local, remote: false };

  const input = buildStreamUrl(cfg, trackId);
  if (!sameServer(cfg.url, input)) throw new Error(MSG_NOT_CONFIGURED);
  const localAllowlist = allowlistForBaseUrl(cfg.url);
  const check = await validateUrl(input, { allowedProtocols: ['http:', 'https:'], localAllowlist });
  if (!check.valid) throw new Error(navidromeErrorText(check.error ?? 'Navidrome URL is not allowed'));

  try {
    await ping({ ...cfg, requestTimeoutMs: 5_000 });
  } catch (err) {
    const message = err instanceof Error ? err.message : MSG_UNREACHABLE;
    throw new Error(navidromeErrorText(message));
  }

  return { input, remote: true, localAllowlist };
}

/** Prisma-backed store used by running bots and the library routes. */
export function prismaSubsonicStore(prisma: {
  openSubsonicSettings: {
    findUnique(args: { where: { serverConfigId: number } }): Promise<OpenSubsonicSettingsRow | null>;
  };
  song: {
    findFirst(args: {
      where: { serverConfigId: number; filePath: string };
      select: { subsonicPath: true };
    }): Promise<{ subsonicPath: string | null } | null>;
    updateMany(args: {
      where: { serverConfigId: number; filePath: string };
      data: { subsonicPath: string };
    }): Promise<unknown>;
  };
}): OpenSubsonicStore {
  return {
    settings: (serverConfigId) => prisma.openSubsonicSettings.findUnique({ where: { serverConfigId } }),
    reportedPath: async (serverConfigId, reference) => {
      const song = await prisma.song.findFirst({
        where: { serverConfigId, filePath: reference },
        select: { subsonicPath: true },
      });
      return song?.subsonicPath ?? null;
    },
    rememberPath: (serverConfigId, reference, reported) => prisma.song.updateMany({
      where: { serverConfigId, filePath: reference },
      data: { subsonicPath: reported },
    }).then(() => undefined),
  };
}
