import { Router, type Request, type Response } from 'express';
import { requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { encrypt } from '../utils/crypto.js';
import { validateUrl } from '../utils/url-validator.js';
import {
  allowlistForBaseUrl,
  credentialsFromRow,
  type OpenSubsonicSettingsRow,
} from '../voice/audio/opensubsonic-playback.js';
import { isFolderReadable, validateMusicFolder } from '../voice/audio/opensubsonic-local.js';
import {
  assertTrackId,
  getTrack,
  navidromeErrorText,
  normalizeBaseUrl,
  ping,
  searchTracks,
  subsonicReference,
  validateSearchQuery,
  type OpenSubsonicConfig,
} from '../voice/audio/opensubsonic.js';

export const openSubsonicRoutes: Router = Router({ mergeParams: true });

openSubsonicRoutes.use(requireRole('admin'));

function configId(req: Request): number {
  const id = Number(req.params.configId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError(400, 'Invalid server');
  return id;
}

function settingsTable(req: Request) {
  return req.app.locals.prisma.openSubsonicSettings;
}

function savedRow(req: Request): Promise<OpenSubsonicSettingsRow | null> {
  return settingsTable(req).findUnique({ where: { serverConfigId: configId(req) } });
}

const pendingTrackAdds = new Map<string, Promise<void>>();

/**
 * Serialize concurrent POST /tracks requests for the same (serverConfigId, reference).
 * Stream songs share filePath = "" on Song, so a global unique constraint on
 * (serverConfigId, filePath) cannot be added; serializing per track and inserting
 * inside a transaction prevents duplicate Subsonic rows under concurrent clicks.
 */
async function withTrackAddLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = pendingTrackAdds.get(key) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  pendingTrackAdds.set(key, chained);
  await previous;
  try {
    return await work();
  } finally {
    release?.();
    if (pendingTrackAdds.get(key) === chained) {
      pendingTrackAdds.delete(key);
    }
  }
}

function isWriteConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? err.code : undefined;
  const message = 'message' in err && typeof err.message === 'string' ? err.message : '';
  return code === 'P2034' || code === 'P2028' || /database is locked|SQLITE_BUSY/i.test(message);
}

interface SongRow {
  subsonicPath?: string | null;
  [key: string]: unknown;
}

interface SongTx {
  song: {
    findFirst(args: { where: { serverConfigId: number; filePath: string } }): Promise<SongRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<SongRow>;
  };
}

interface SongPrisma extends SongTx {
  $transaction<T>(fn: (tx: SongTx) => Promise<T>): Promise<T>;
}

async function createSubsonicSongOnce(
  prisma: SongPrisma,
  serverConfigId: number,
  reference: string,
  data: Record<string, unknown>,
): Promise<{ song: SongRow; created: boolean }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => { // NOSONAR: retries run one after another
        const existing = await tx.song.findFirst({ where: { serverConfigId, filePath: reference } });
        if (existing) return { song: existing, created: false };
        const created = await tx.song.create({ data });
        return { song: created, created: true };
      });
    } catch (err) {
      if (attempt >= 3 || !isWriteConflict(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt)); // NOSONAR: back off before the next attempt
    }
  }
}

function publicSettings(row: OpenSubsonicSettingsRow | null) {
  return {
    enabled: row?.enabled ?? false,
    url: row?.url ?? '',
    username: row?.username ?? '',
    hasPassword: !!row?.password,
    musicFolder: row?.musicFolder ?? '',
  };
}

async function assertBaseUrl(raw: string): Promise<string> {
  let url: string;
  try {
    url = normalizeBaseUrl(raw);
  } catch (err) {
    throw new AppError(400, err instanceof Error ? err.message : 'Navidrome URL is not valid');
  }
  let allowlist;
  try {
    allowlist = allowlistForBaseUrl(url);
  } catch (err) {
    throw new AppError(400, err instanceof Error ? err.message : 'Navidrome URL is not allowed');
  }
  const check = await validateUrl(url, { allowedProtocols: ['http:', 'https:'], localAllowlist: allowlist });
  if (!check.valid) throw new AppError(400, `Navidrome: ${check.error}`);
  return url;
}

function assertUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw new AppError(400, 'User name must be text');
  const username = raw.trim();
  if (!username || username.length > 200 || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new AppError(400, 'Enter a Navidrome user name');
  }
  return username;
}

interface SettingsBody {
  enabled: boolean;
  url: string;
  username: string;
  password: string;
  musicFolder: string | null;
}

function parseBody(raw: unknown): SettingsBody {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError(400, 'Invalid Navidrome settings');
  const body = raw as Record<string, unknown>;
  const keys = ['enabled', 'url', 'username', 'password', 'musicFolder'];
  if (Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key))) {
    throw new AppError(400, 'Invalid Navidrome settings');
  }
  if (typeof body.enabled !== 'boolean') throw new AppError(400, 'enabled must be a boolean');
  if (typeof body.url !== 'string' || typeof body.password !== 'string' || typeof body.musicFolder !== 'string') {
    throw new AppError(400, 'Invalid Navidrome settings');
  }
  let musicFolder: string | null;
  try {
    musicFolder = validateMusicFolder(body.musicFolder);
  } catch (err) {
    throw new AppError(400, err instanceof Error ? err.message : 'Music folder is not valid');
  }
  return {
    enabled: body.enabled,
    url: body.url,
    username: assertUsername(body.username),
    password: body.password,
    musicFolder,
  };
}

async function requireConfig(req: Request): Promise<OpenSubsonicConfig> {
  let cfg: OpenSubsonicConfig | null;
  try {
    cfg = credentialsFromRow(await savedRow(req));
  } catch (err) {
    throw new AppError(400, err instanceof Error ? err.message : 'Navidrome settings could not be read');
  }
  if (!cfg) throw new AppError(400, 'Save the Navidrome URL, user name and password first');
  const url = await assertBaseUrl(cfg.url);
  return { ...cfg, url };
}

function failure(err: unknown): AppError {
  const message = err instanceof Error ? err.message : 'Navidrome request failed';
  return new AppError(502, navidromeErrorText(message));
}

// GET /settings — the password is never returned
openSubsonicRoutes.get('/settings', async (req: Request, res: Response, next) => {
  try {
    res.json(publicSettings(await savedRow(req)));
  } catch (err) { next(err); }
});

// PUT /settings — an empty password keeps the saved one
openSubsonicRoutes.put('/settings', async (req: Request, res: Response, next) => {
  try {
    const id = configId(req);
    const body = parseBody(req.body);
    const current = await savedRow(req);
    const url = body.url.trim() ? await assertBaseUrl(body.url) : null;
    if (body.enabled && (!url || !body.username || !(body.password || current?.password))) {
      throw new AppError(400, 'Save the Navidrome URL, user name and password before enabling it');
    }
    const password = body.password ? encrypt(body.password) : current?.password ?? null;
    const data = {
      enabled: body.enabled,
      url,
      username: body.username,
      password,
      musicFolder: body.musicFolder,
    };
    const row = await settingsTable(req).upsert({
      where: { serverConfigId: id },
      update: data,
      create: { serverConfigId: id, ...data },
    });
    res.json(publicSettings(row));
  } catch (err) { next(err); }
});

// POST /test — the saved server, and whether the music folder can be read
openSubsonicRoutes.post('/test', async (req: Request, res: Response, next) => {
  try {
    const row = await savedRow(req);
    const cfg = await requireConfig(req);
    const folderReadable = row?.musicFolder ? await isFolderReadable(row.musicFolder) : null;
    try {
      const info = await ping(cfg);
      res.json({ ok: true, ...info, folderReadable });
    } catch (err) {
      throw failure(err);
    }
  } catch (err) { next(err); }
});

// POST /search — library search. Reported file paths stay on the server.
openSubsonicRoutes.post('/search', async (req: Request, res: Response, next) => {
  try {
    const cfg = await requireConfig(req);
    let query: string;
    try {
      query = validateSearchQuery((req.body as { query?: unknown } | null)?.query);
    } catch (err) {
      throw new AppError(400, err instanceof Error ? err.message : 'Enter a search term');
    }
    try {
      const tracks = await searchTracks(cfg, query);
      res.json(tracks.map(({ path: _path, ...track }) => track));
    } catch (err) {
      throw failure(err);
    }
  } catch (err) { next(err); }
});

// POST /tracks — remember a track. Nothing is copied to disk.
openSubsonicRoutes.post('/tracks', async (req: Request, res: Response, next) => {
  try {
    const id = configId(req);
    const cfg = await requireConfig(req);
    let trackId: string;
    try {
      trackId = assertTrackId((req.body as { id?: unknown } | null)?.id);
    } catch (err) {
      throw new AppError(400, err instanceof Error ? err.message : 'OpenSubsonic track id is not valid');
    }
    const reference = subsonicReference(trackId);
    const result = await withTrackAddLock(`${id}:${reference}`, async () => {
      const existing = await req.app.locals.prisma.song.findFirst({
        where: { serverConfigId: id, filePath: reference },
      });
      if (existing) return { song: existing, created: false };
      let track;
      try {
        track = await getTrack(cfg, trackId);
      } catch (err) {
        throw failure(err);
      }
      return createSubsonicSongOnce(req.app.locals.prisma, id, reference, {
        title: track.title,
        artist: track.artist,
        duration: track.duration,
        filePath: reference,
        source: 'subsonic',
        sourceUrl: null,
        subsonicPath: track.path,
        fileSize: track.size,
        serverConfigId: id,
      });
    });
    const { subsonicPath: _path, ...song } = result.song;
    res.status(result.created ? 201 : 200).json(song);
  } catch (err) { next(err); }
});
