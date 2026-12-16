import fs from 'node:fs';
import path from 'node:path';
import { stripTrailingSlashes } from './opensubsonic.js';

/**
 * Local-folder playback for OpenSubsonic tracks. When the server's music
 * folder is mounted here, a track is read from that folder instead of HTTP.
 *
 * The reported path comes from a remote server, so it is used only when the
 * resolved file stays inside the configured folder.
 *
 * Adapted from pol4rfuchs/ts6-manager (MIT), commit b964b1a.
 * Copyright (c) pol4rfuchs. See CREDITS.md.
 */

export const MAX_MUSIC_FOLDER_LENGTH = 500;

/** The music-folder setting, or null when local playback is off. */
export function validateMusicFolder(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'string') throw new Error('Music folder must be text');
  const raw = input.trim();
  if (!raw) return null;
  if (raw.length > MAX_MUSIC_FOLDER_LENGTH) {
    throw new Error(`Music folder is too long (at most ${MAX_MUSIC_FOLDER_LENGTH} characters)`);
  }
  if (raw.includes('\0')) throw new Error('Music folder contains an invalid character');
  if (!path.posix.isAbsolute(raw)) throw new Error('Music folder must be an absolute path, for example /media/music');
  if (raw.split('/').includes('..')) throw new Error('Music folder must not contain ".."');
  const normalized = stripTrailingSlashes(path.posix.normalize(raw));
  if (!normalized || normalized === '/') throw new Error('Music folder must not be the root of the file system');
  return normalized;
}

/**
 * Map a path the server reported onto a candidate inside `folder`, or null.
 * An absolute path is used only when it already lies inside the folder, which
 * is the case when both apps see the music under the same path.
 */
export function mapSubsonicPath(folder: string, reported: string | null | undefined): string | null {
  if (typeof reported !== 'string') return null;
  const value = reported.trim();
  if (!value || value.includes('\0')) return null;
  if (path.posix.isAbsolute(value)) {
    const normalized = path.posix.normalize(value);
    return normalized.startsWith(`${folder}/`) ? normalized : null;
  }
  if (value.split(/[\\/]/).includes('..')) return null;
  return path.posix.join(folder, value);
}

/** Real path of a readable regular file inside the folder, or null. */
export async function resolveLocalFile(folder: string, reported: string | null | undefined): Promise<string | null> {
  const candidate = mapSubsonicPath(folder, reported);
  if (!candidate) return null;
  try {
    const realFolder = await fs.promises.realpath(folder);
    const realFile = await fs.promises.realpath(candidate);
    const prefix = realFolder.endsWith(path.sep) ? realFolder : realFolder + path.sep;
    if (!realFile.startsWith(prefix)) return null;
    const stat = await fs.promises.stat(realFile);
    if (!stat.isFile()) return null;
    await fs.promises.access(realFile, fs.constants.R_OK);
    return realFile;
  } catch {
    return null;
  }
}

/** Whether the folder exists and can be read. File names are not listed. */
export async function isFolderReadable(folder: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(folder);
    if (!stat.isDirectory()) return false;
    await fs.promises.access(folder, fs.constants.R_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
