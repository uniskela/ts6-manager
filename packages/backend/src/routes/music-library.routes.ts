import { downloadJobs } from '../voice/audio/download-progress.js';
import { Router, Request, Response } from 'express';
import { requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import {
  downloadYouTube,
  searchYouTube,
  getYouTubeUrlInfo,
  fetchYouTubeVideoMeta,
  parseYouTubeUrl,
  isSpotifyShareUrl,
  resolveSpotifyToYouTube,
} from '../voice/audio/youtube.js';
import { resolveSpotifyCollection } from '../voice/audio/spotify.js';
import { getImportJob, startYouTubePlaylistImport } from '../voice/audio/youtube-playlist-import.js';
import {
  appleMusicTrackToYouTubeUrl,
  isAppleMusicShareUrl,
  resolveAppleMusicTracks,
} from '../voice/audio/apple-music.js';
import {
  looksLikeYouTubeIdTitle,
  parseTitleArtistFromFilename,
  probeAudioTags,
  youtubeIdFromFilename,
} from '../voice/audio/metadata.js';
import { loadMaxPlaylistImport } from '../utils/app-settings.js';
import { removeSongFileIfUnused, withLibraryFileLock } from '../voice/audio/library-files.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import rateLimit from 'express-rate-limit';

const MUSIC_DIR = process.env.MUSIC_DIR || '/data/music';
/** Uploads in progress; the scan skips them. */
const UPLOADING_PREFIX = '.uploading-';
const ALLOWED_EXTENSIONS = ['.mp3', '.wav', '.flac', '.ogg', '.opus', '.m4a', '.aac', '.wma', '.webm'];
/** Cap Apple Music → YouTube matches for library info / import previews. */
const APPLE_MUSIC_INFO_CAP = 100;
/** Parallel yt-dlp searches so Load does not time out on large playlists. */
const APPLE_MUSIC_YT_CONCURRENCY = 8;

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

type CollectionInfo = {
  type: 'video' | 'playlist';
  items: Array<{ id: string; title: string; artist: string; duration: number; thumbnail: string }>;
  title?: string;
  sourceTrackCount?: number;
  matchedCount?: number;
  cappedAt?: number;
};

async function resolveAppleMusicAsYouTubeInfo(url: string, cap = APPLE_MUSIC_INFO_CAP): Promise<CollectionInfo> {
  let am;
  try {
    am = await resolveAppleMusicTracks(url);
  } catch (err: any) {
    throw new AppError(502, err?.message || 'Could not resolve that Apple Music URL');
  }
  return matchCollectionAsYouTubeInfo(am, 'Apple Music', cap);
}

/** Match a Spotify / Apple Music track list on YouTube and shape it like yt-dlp playlist info. */
async function matchCollectionAsYouTubeInfo(
  am: { title?: string; tracks: { artist: string; title: string }[] },
  source: string,
  cap = APPLE_MUSIC_INFO_CAP,
): Promise<CollectionInfo> {
  if (!am.tracks.length) {
    throw new AppError(502, `Could not resolve any tracks from that ${source} URL`);
  }

  const tracks = am.tracks.slice(0, cap);
  console.log(
    `[MusicLibrary] ${source} “${am.title || 'playlist'}”: ${am.tracks.length} tracks — matching first ${tracks.length} on YouTube (concurrency ${APPLE_MUSIC_YT_CONCURRENCY})`,
  );

  const matched = await mapPool(tracks, APPLE_MUSIC_YT_CONCURRENCY, async (track) => {
    try {
      const ytUrl = await appleMusicTrackToYouTubeUrl(track);
      if (!ytUrl) return null;
      const videoId = parseYouTubeUrl(ytUrl).videoId;
      if (!videoId) return null;
      return {
        id: videoId,
        title: track.title,
        artist: track.artist || 'Unknown',
        duration: 0,
        thumbnail: '',
      };
    } catch {
      return null;
    }
  });

  const items = matched.filter(
    (item): item is { id: string; title: string; artist: string; duration: number; thumbnail: string } =>
      item != null,
  );

  if (!items.length) {
    throw new AppError(502, `No YouTube matches found for that ${source} URL`);
  }

  console.log(`[MusicLibrary] ${source} match complete: ${items.length}/${tracks.length} YouTube hits`);

  return {
    type: items.length > 1 ? 'playlist' : 'video',
    items,
    title: am.title,
    sourceTrackCount: am.tracks.length,
    matchedCount: items.length,
    cappedAt: tracks.length,
  };
}

/** Resolve a Spotify share link to its best YouTube match before yt-dlp sees it. */
async function resolveSpotifyForYouTube(url: string): Promise<string> {
  try {
    return await resolveSpotifyToYouTube(url);
  } catch (err: any) {
    throw new AppError(502, err?.message || 'Could not resolve that Spotify URL');
  }
}

/** Read a Spotify playlist / album track list; null for single tracks. */
async function resolveSpotifyCollectionOrThrow(url: string) {
  try {
    return await resolveSpotifyCollection(url);
  } catch (err: any) {
    throw new AppError(502, err?.message || 'Could not resolve that Spotify URL');
  }
}

async function resolveMediaUrlForYouTubeDownload(url: string): Promise<string> {
  if (isSpotifyShareUrl(url)) {
    if (await resolveSpotifyCollectionOrThrow(url)) {
      throw new AppError(
        400,
        'Spotify playlists and albums cannot be downloaded as a single track — Load the URL first, then download selected songs or use !play / Play URL',
      );
    }
    return resolveSpotifyForYouTube(url);
  }
  if (!isAppleMusicShareUrl(url)) return url;
  let am;
  try {
    am = await resolveAppleMusicTracks(url);
  } catch (err: any) {
    throw new AppError(502, err?.message || 'Could not resolve that Apple Music URL');
  }
  if (!am.tracks.length) {
    throw new AppError(502, 'Could not resolve any tracks from that Apple Music URL');
  }
  if (am.tracks.length > 1) {
    throw new AppError(
      400,
      'Apple Music playlists cannot be downloaded as a single track — Load the URL first, then download selected songs or use !play / Play URL',
    );
  }
  const ytUrl = await appleMusicTrackToYouTubeUrl(am.tracks[0]);
  if (!ytUrl) {
    throw new AppError(
      502,
      `No YouTube match for Apple Music track: ${am.tracks[0].artist} - ${am.tracks[0].title}`,
    );
  }
  return ytUrl;
}
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

// Ensure music directory exists
if (!fs.existsSync(MUSIC_DIR)) {
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
}

async function enrichYouTubeIdFile(
  filePath: string,
  videoId: string,
): Promise<{
  title: string;
  artist: string | null;
  duration: number | null;
  source: string;
  sourceUrl: string;
}> {
  const tags = await probeAudioTags(filePath);
  let title = tags.title;
  let artist = tags.artist ?? null;
  let duration = tags.duration ?? null;

  if (!title || looksLikeYouTubeIdTitle(title)) {
    try {
      const meta = await fetchYouTubeVideoMeta(videoId);
      if (meta) {
        title = meta.title;
        artist = artist || meta.artist;
        if (duration == null && meta.duration) duration = meta.duration;
      }
    } catch {
      /* keep filename fallback */
    }
  }

  if (!title) title = videoId;
  if (duration == null) {
    try {
      duration = await getAudioDuration(filePath);
    } catch {
      /* ignore */
    }
  }

  return {
    title,
    artist,
    duration,
    source: 'youtube',
    sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/** Where an upload is written, and where it is published; built only from our own id and a known extension. */
interface UploadPaths { temp: string; final: string }
const uploadPaths = new WeakMap<Request, UploadPaths>();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, MUSIC_DIR),
  filename: (req, file, cb) => {
    // The file filter has already accepted the extension; take it from the list, not the request.
    const ext = ALLOWED_EXTENSIONS.find((allowed) => allowed === path.extname(file.originalname).toLowerCase());
    if (!ext) { cb(new Error('Unsupported file type'), ''); return; }
    const id = randomUUID();
    // A temporary name the scan ignores (it keeps the extension for probing);
    // the upload is published under the library lock.
    const name = `${UPLOADING_PREFIX}${id}${ext}`;
    uploadPaths.set(req as Request, { temp: path.join(MUSIC_DIR, name), final: path.join(MUSIC_DIR, `${id}${ext}`) });
    cb(null, name);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${ext}`));
    }
  },
});

/** Bound expensive FS / yt-dlp operations (scan, import, batch download). */
const heavyMusicOpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many library scan/import requests, please try again later' },
});

/** Slightly higher budget for single downloads / uploads. */
const musicWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many library write requests, please try again later' },
});

/** Polling is expected every ~2s while a job is active, but still needs an abuse ceiling. */
const downloadStatusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many download status requests, please try again shortly' },
});

/** The path a Navidrome server reported stays on the server. */
function librarySong<T extends { subsonicPath?: string | null }>(song: T) {
  const { subsonicPath: _reported, ...rest } = song;
  return rest;
}

export const musicLibraryRoutes: Router = Router({ mergeParams: true });

musicLibraryRoutes.use(requireRole('admin'));

// GET /songs — List songs for this server
musicLibraryRoutes.get('/songs', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const songs = await prisma.song.findMany({
      where: { serverConfigId: configId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(songs.map(librarySong));
  } catch (err) { next(err); }
});

/** Positive whole number from a query param, or a default when omitted/empty. */
function parsePositivePageInt(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw));
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new AppError(400, 'page and pageSize must be positive whole numbers');
  }
  return n;
}

// GET /songs/search — Paged title/artist search (before any /songs/:id route)
// SQLite: Prisma `contains` maps to LIKE, which is case-insensitive for ASCII.
musicLibraryRoutes.get('/songs/search', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const page = parsePositivePageInt(req.query.page, 1);
    const pageSize = Math.min(100, parsePositivePageInt(req.query.pageSize, 50));

    const where = {
      serverConfigId: configId,
      ...(search
        ? {
            OR: [
              { title: { contains: search } },
              { artist: { contains: search } },
            ],
          }
        : {}),
    };

    const [total, songs] = await Promise.all([
      prisma.song.count({ where }),
      prisma.song.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    res.json({ total, page, pageSize, songs: songs.map(librarySong) });
  } catch (err) { next(err); }
});

/**
 * SQLite write conflicts surface from Prisma as P2034 or a "database is locked"
 * error; P2028 is a transaction that could not start in time behind another one.
 */
function isWriteConflict(err: any): boolean {
  return err?.code === 'P2034' || err?.code === 'P2028' || /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? ''));
}

/**
 * Add a row for a scanned file, unless the file is gone or this server already
 * has a row for it. The check and the insert run in one transaction, retried a
 * few times when another writer holds the database.
 */
async function adoptScannedFile(prisma: any, configId: number, filePath: string, data: Record<string, unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx: any) => { // NOSONAR: retries run one after another
        if (!fs.existsSync(filePath)) return null;
        const taken = await tx.song.findFirst({ where: { serverConfigId: configId, filePath } });
        return taken ? null : tx.song.create({ data });
      });
    } catch (err) {
      if (attempt >= 3 || !isWriteConflict(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt)); // NOSONAR: back off before the next attempt
    }
  }
}

// POST /scan — Import audio files already present under MUSIC_DIR
musicLibraryRoutes.post('/scan', heavyMusicOpLimiter, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);

    const existing = await prisma.song.findMany({
      where: { serverConfigId: configId },
    });
    const knownByPath = new Map<string, (typeof existing)[number]>(
      existing.map((s: (typeof existing)[number]) => [s.filePath, s]),
    );

    const entries = fs.readdirSync(MUSIC_DIR, { withFileTypes: true });
    let imported = 0;
    let updated = 0;
    const created: unknown[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(UPLOADING_PREFIX)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_EXTENSIONS.includes(ext)) continue;
      const filePath = path.join(MUSIC_DIR, entry.name);
      const ytId = youtubeIdFromFilename(entry.name);
      const known = knownByPath.get(filePath);

      if (known) {
        // Repair rows that were scanned as local with a bare YouTube id title.
        const needsRepair =
          ytId &&
          (known.source === 'local' ||
            looksLikeYouTubeIdTitle(known.title) ||
            !known.sourceUrl);
        if (needsRepair && ytId) {
          const enriched = await enrichYouTubeIdFile(filePath, ytId);
          const confirmed = enriched.title !== ytId;
          if (
            confirmed &&
            (enriched.title !== known.title ||
              known.source !== 'youtube' ||
              !known.sourceUrl)
          ) {
            const song = await prisma.song.update({
              where: { id: known.id },
              data: {
                title: enriched.title,
                artist: enriched.artist ?? known.artist,
                duration: enriched.duration ?? known.duration,
                source: 'youtube',
                sourceUrl: enriched.sourceUrl,
              },
            });
            updated++;
            created.push(song);
          }
        }
        continue;
      }

      // Removals do not wait for a scan, so a listed file can be gone by now.
      const stat = fs.statSync(filePath, { throwIfNoEntry: false });
      if (!stat) continue;
      let songData: {
        title: string;
        artist: string | null;
        duration: number | null;
        filePath: string;
        source: string;
        sourceUrl: string | null;
        fileSize: number;
        serverConfigId: number;
      };

      if (ytId) {
        const enriched = await enrichYouTubeIdFile(filePath, ytId);
        // Only mark as youtube when yt-dlp returned a real title (avoids false positives).
        const confirmed =
          enriched.title !== ytId && enriched.source === 'youtube' && !!enriched.sourceUrl;
        if (confirmed) {
          songData = {
            title: enriched.title,
            artist: enriched.artist,
            duration: enriched.duration,
            filePath,
            source: enriched.source,
            sourceUrl: enriched.sourceUrl,
            fileSize: stat.size,
            serverConfigId: configId,
          };
        } else {
          const fromName = parseTitleArtistFromFilename(entry.name);
          songData = {
            title: fromName.title,
            artist: fromName.artist,
            duration: enriched.duration,
            filePath,
            source: 'local',
            sourceUrl: null,
            fileSize: stat.size,
            serverConfigId: configId,
          };
        }
      } else {
        const tags = await probeAudioTags(filePath);
        const fromName = parseTitleArtistFromFilename(entry.name);
        const title = tags.title || fromName.title;
        const artist = tags.artist || fromName.artist;
        let duration = tags.duration ?? null;
        if (duration == null) {
          try {
            duration = await getAudioDuration(filePath);
          } catch {
            /* ignore */
          }
        }
        songData = {
          title,
          artist,
          duration,
          filePath,
          source: 'local',
          sourceUrl: null,
          fileSize: stat.size,
          serverConfigId: configId,
        };
      }

      // Adopting the file runs under the library file lock, after the slow probing above:
      // a removal cannot delete it between its last reference check and this row.
      // Only files without a row in `knownByPath` get here; the check is repeated under the lock.
      const song = await withLibraryFileLock(() => adoptScannedFile(prisma, configId, filePath, songData)); // NOSONAR: files are adopted one at a time, each briefly under the lock
      if (!song) continue;
      created.push(song);
      imported++;
    }

    res.json({ imported, updated, songs: created });
  } catch (err) { next(err); }
});

// POST /upload — Upload audio file
musicLibraryRoutes.post('/upload', musicWriteLimiter, upload.single('file'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const file = req.file;
    const paths = uploadPaths.get(req);
    if (!file || !paths) throw new AppError(400, 'No file uploaded');

    const tags = await probeAudioTags(paths.temp);
    const fromName = parseTitleArtistFromFilename(file.originalname);
    const title = tags.title || fromName.title;
    const artist = tags.artist || fromName.artist;
    let duration = tags.duration ?? null;
    if (duration == null) {
      try { duration = await getAudioDuration(paths.temp); } catch { /* ignore */ }
    }

    // Publish the file under its final name together with its row.
    const finalPath = paths.final;
    const song = await withLibraryFileLock(async () => {
      fs.renameSync(paths.temp, finalPath);
      try {
        return await prisma.song.create({
          data: {
            title,
            artist,
            duration,
            filePath: finalPath,
            source: 'local',
            fileSize: file.size,
            serverConfigId: configId,
          },
        });
      } catch (err) {
        // Nothing else can know this fresh name yet: no row, no file.
        fs.rmSync(finalPath, { force: true });
        throw err;
      }
    });

    res.status(201).json(song);
  } catch (err) {
    // A failed upload leaves no temporary file behind (it was never published).
    const paths = uploadPaths.get(req);
    if (paths) fs.rm(paths.temp, { force: true }, () => undefined);
    next(err);
  }
});

/** Files the bots have playing or queued. */
function queuedSongFiles(manager: VoiceBotManager | undefined): string[] {
  const files: string[] = [];
  for (const { id } of manager?.listBots() ?? []) {
    const bot = manager?.getBot(id);
    if (!bot) continue;
    for (const item of [bot.nowPlaying, ...bot.queue.getAll()]) {
      if (item?.filePath) files.push(item.filePath);
    }
  }
  return files;
}

/** A route id written as a plain positive whole number ("12", not "1e1", "0x0c" or "12abc"); otherwise null. */
function positiveId(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

// DELETE /songs/:id — Delete song
musicLibraryRoutes.delete('/songs/:id', musicWriteLimiter, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = positiveId(req.params.configId);
    const id = positiveId(req.params.id);
    // Only songs of the server in the URL: another server's song is "not found" and nothing is removed.
    const scope = { id, serverConfigId: configId };
    const song = id !== null && configId !== null
      ? await prisma.song.findFirst({ where: scope })
      : null;
    if (!song) throw new AppError(404, 'Song not found');

    const { count } = await prisma.song.deleteMany({ where: scope });
    // Removed by a concurrent request in the meantime.
    if (count === 0) throw new AppError(404, 'Song not found');
    // The file goes too, unless something else still uses it (see removeSongFileIfUnused).
    try {
      const outcome = await removeSongFileIfUnused({
        filePath: song.filePath,
        musicDir: MUSIC_DIR,
        otherSongPaths: async () => (await prisma.song.findMany({
          where: { id: { not: id }, filePath: { not: '' } },
          select: { filePath: true },
        })).map((row: { filePath: string }) => row.filePath),
        queuedPaths: () => queuedSongFiles(req.app.locals.voiceBotManager),
        onUnverifiable: (file, reason) => console.warn(`[MusicLibrary] Could not identify ${file} (${reason}); keeping the file of removed song ${id}`),
      });
      if (outcome !== 'removed' && outcome !== 'missing') console.log(`[MusicLibrary] Kept the file of removed song ${id} (${outcome})`);
    } catch (err) {
      // The song is gone; a file that could not be removed stays and is logged.
      console.warn(`[MusicLibrary] Could not remove the file of song ${id}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`);
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /youtube/search — Search YouTube
musicLibraryRoutes.post('/youtube/search', async (req: Request, res: Response, next) => {
  try {
    const { query } = req.body;
    if (!query) throw new AppError(400, 'query is required');
    const results = await searchYouTube(query, 10);
    res.json(results);
  } catch (err) { next(err); }
});

// Background explicit downloads: existing auth + admin role + server middleware still apply.
musicLibraryRoutes.post('/youtube/download-jobs', heavyMusicOpLimiter, async (req: Request, res: Response, next) => {
  try {
    const configId = Number(req.params.configId);
    const { urls } = req.body;
    if (!Array.isArray(urls) || !urls.length || urls.length > 250 || urls.some(url => typeof url !== 'string' || url.length > 4096)) {
      throw new AppError(400, 'urls must contain 1–250 URLs');
    }
    if (!Number.isSafeInteger(configId) || configId < 1) throw new AppError(400, 'Invalid server config ID');
    let job;
    try { job = downloadJobs.create(configId, req.user!.id, urls.length); }
    catch { throw new AppError(429, 'Download capacity reached; try again later'); }
    const prisma = req.app.locals.prisma;
    void downloadJobs.run(job, urls, async (url, progress, signal) => {
      const resolvedUrl = await resolveMediaUrlForYouTubeDownload(url);
      const parsed = parseYouTubeUrl(resolvedUrl);
      // Explicit download jobs accept canonical YouTube videos only, never arbitrary
      // extractor URLs, local files, option-like inputs or redirecting user hosts.
      if (!parsed.watchUrl) throw new AppError(400, 'A YouTube video URL is required');
      const mediaUrl = parsed.watchUrl;
      signal.throwIfAborted();
      const { filePath, info } = await downloadYouTube(mediaUrl, MUSIC_DIR, progress, signal);
      signal.throwIfAborted();
      const data = { title: info.title, artist: info.artist, duration: info.duration, filePath,
        source: 'youtube', sourceUrl: mediaUrl, fileSize: fs.statSync(filePath).size, serverConfigId: configId };
      const existing = await prisma.song.findFirst({ where: { sourceUrl: mediaUrl, serverConfigId: configId } });
      return existing ? prisma.song.update({ where: { id: existing.id }, data }) : prisma.song.create({ data });
    });
    res.status(202).json({ jobId: job.id });
  } catch (err) { next(err); }
});

musicLibraryRoutes.get('/youtube/download-jobs/:jobId', downloadStatusLimiter, (req: Request, res: Response, next) => {
  const job = downloadJobs.get(String(req.params.jobId), Number(req.params.configId), req.user!.id);
  if (!job) return next(new AppError(404, 'Download job not found or expired'));
  res.json(job);
});

// POST /youtube/download — Download from YouTube (Apple Music single tracks are resolved first)
musicLibraryRoutes.post('/youtube/download', musicWriteLimiter, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const { url } = req.body;
    if (!url) throw new AppError(400, 'url is required');

    const mediaUrl = await resolveMediaUrlForYouTubeDownload(url);
    const { filePath, info } = await downloadYouTube(mediaUrl, MUSIC_DIR);
    const fileStats = fs.statSync(filePath);

    // Check if song already exists for this server (by sourceUrl)
    const existing = await prisma.song.findFirst({
      where: { sourceUrl: mediaUrl, serverConfigId: configId },
    });
    if (existing) {
      return res.json(existing);
    }

    const song = await prisma.song.create({
      data: {
        title: info.title,
        artist: info.artist,
        duration: info.duration,
        filePath,
        source: 'youtube',
        sourceUrl: mediaUrl,
        fileSize: fileStats.size,
        serverConfigId: configId,
      },
    });

    res.status(201).json(song);
  } catch (err) { next(err); }
});

// POST /youtube/info — Get info about a YouTube / Apple Music / Spotify URL (video or playlist)
musicLibraryRoutes.post('/youtube/info', async (req: Request, res: Response, next) => {
  try {
    const { url } = req.body;
    if (!url || typeof url !== 'string') throw new AppError(400, 'url is required');
    const trimmed = url.trim();
    if (isAppleMusicShareUrl(trimmed)) {
      const prisma = req.app.locals.prisma;
      const cap = await loadMaxPlaylistImport(prisma);
      const info = await resolveAppleMusicAsYouTubeInfo(trimmed, cap);
      return res.json(info);
    }
    if (isSpotifyShareUrl(trimmed)) {
      const collection = await resolveSpotifyCollectionOrThrow(trimmed);
      if (collection) {
        const cap = await loadMaxPlaylistImport(req.app.locals.prisma);
        return res.json(await matchCollectionAsYouTubeInfo(collection, 'Spotify', cap));
      }
      return res.json(await getYouTubeUrlInfo(await resolveSpotifyForYouTube(trimmed)));
    }
    const info = await getYouTubeUrlInfo(trimmed);
    res.json(info);
  } catch (err: any) {
    if (err instanceof AppError) return next(err);
    next(new AppError(502, err?.message || 'Failed to load URL info'));
  }
});

// POST /youtube/import-playlist — Start background YouTube playlist import
musicLibraryRoutes.post('/youtube/import-playlist', heavyMusicOpLimiter, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const { url, playlistName, playlistId, reimport, musicBotId, clearFirst } = req.body;
    if (!url) throw new AppError(400, 'url is required');

    const voiceBotManager = req.app.locals.voiceBotManager as VoiceBotManager | undefined;
    const jobId = await startYouTubePlaylistImport(
      prisma,
      configId,
      url.trim(),
      {
        playlistName,
        playlistId: playlistId != null ? parseInt(playlistId) : undefined,
        reimport: !!reimport,
        musicBotId: musicBotId != null ? parseInt(musicBotId) : undefined,
        clearFirst: !!clearFirst,
      },
      { voiceBotManager },
    );
    res.status(202).json({ jobId });
  } catch (err) { next(err); }
});

// GET /youtube/import/:jobId — Poll import job status
musicLibraryRoutes.get('/youtube/import/:jobId', async (req: Request, res: Response, next) => {
  try {
    const job = getImportJob(req.params.jobId as string);
    if (!job) throw new AppError(404, 'Import job not found');
    res.json(job);
  } catch (err) { next(err); }
});

// POST /youtube/download-batch — Download multiple YouTube videos
musicLibraryRoutes.post('/youtube/download-batch', heavyMusicOpLimiter, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const { urls } = req.body;
    if (!Array.isArray(urls) || urls.length === 0) throw new AppError(400, 'urls array is required');

    const results: any[] = [];
    const errors: string[] = [];

    for (const url of urls) {
      try {
        // Check if already downloaded
        const existing = await prisma.song.findFirst({
          where: { sourceUrl: url, serverConfigId: configId },
        });
        if (existing) {
          results.push(existing);
          continue;
        }

        const { filePath, info } = await downloadYouTube(url, MUSIC_DIR);
        const fileStats = fs.statSync(filePath);

        const song = await prisma.song.create({
          data: {
            title: info.title,
            artist: info.artist,
            duration: info.duration,
            filePath,
            source: 'youtube',
            sourceUrl: url,
            fileSize: fileStats.size,
            serverConfigId: configId,
          },
        });
        results.push(song);
      } catch (err: any) {
        errors.push(`${url}: ${err.message}`);
      }
    }

    res.json({ results, errors, total: urls.length, downloaded: results.length });
  } catch (err) { next(err); }
});

/**
 * POST /youtube/register — Save YouTube/URL tracks as library songs without downloading.
 * Used by stream playlists so tracks stream/download on demand when played.
 * Body: { items: { url: string, title?: string, artist?: string, duration?: number }[] }
 */
musicLibraryRoutes.post('/youtube/register', musicWriteLimiter, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = parseInt(req.params.configId as string);
    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new AppError(400, 'items array is required');
    }
    if (rawItems.length > 200) {
      throw new AppError(400, 'At most 200 items per register request');
    }

    const results: any[] = [];
    const errors: string[] = [];

    for (const raw of rawItems) {
      const url = typeof raw?.url === 'string' ? raw.url.trim() : '';
      if (!url) {
        errors.push('missing url');
        continue;
      }
      try {
        if (isAppleMusicShareUrl(url)) {
          errors.push(`${url}: resolve Apple Music to YouTube first (Load URL)`);
          continue;
        }
        let watchUrl = url;
        try {
          const parsed = parseYouTubeUrl(url);
          watchUrl = parsed.watchUrl || parsed.canonicalUrl || url;
        } catch {
          /* keep url */
        }

        const existing = await prisma.song.findFirst({
          where: { sourceUrl: watchUrl, serverConfigId: configId },
        });
        if (existing) {
          results.push(existing);
          continue;
        }

        const title =
          (typeof raw.title === 'string' && raw.title.trim()) ||
          watchUrl;
        const artist =
          typeof raw.artist === 'string' && raw.artist.trim() ? raw.artist.trim() : null;
        const duration =
          typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? raw.duration : null;

        const song = await prisma.song.create({
          data: {
            title,
            artist,
            duration,
            // Empty path = on-demand download when played (stream playlists).
            filePath: '',
            source: 'youtube',
            sourceUrl: watchUrl,
            fileSize: null,
            serverConfigId: configId,
          },
        });
        results.push(song);
      } catch (err: any) {
        errors.push(`${url}: ${err.message}`);
      }
    }

    res.status(201).json({
      results,
      errors,
      total: rawItems.length,
      registered: results.length,
    });
  } catch (err) {
    next(err);
  }
});

// Helper: get audio duration via ffprobe
function getAudioDuration(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      filePath,
    ], { shell: false });

    let output = '';
    proc.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffprobe failed'));
      try {
        const parsed = JSON.parse(output);
        resolve(parseFloat(parsed.format.duration) || 0);
      } catch {
        reject(new Error('Failed to parse ffprobe output'));
      }
    });
    proc.on('error', reject);
  });
}
