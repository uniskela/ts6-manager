import fs from 'node:fs/promises';
import path from 'node:path';
import type { VoiceBot } from '../voice-bot.js';
import type { CommandContext } from '../commands/context.js';
import { MEDIA_PREFIX, resolveMediaSource } from './media-source.js';

type Selection = {
  files: string[];
  expires: number;
};

type TvSession = {
  current: string;
  busy: boolean;
};

const selections = new WeakMap<VoiceBot, Map<number, Selection>>();
const sessions = new WeakMap<VoiceBot, TvSession>();
const busy = new WeakSet<VoiceBot>();
const tvPending = new WeakSet<VoiceBot>();



function normalize(text: string): string {
  return text.toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

type MediaCategory = 'movie' | 'series' | 'other';

function mediaCategory(file: string): MediaCategory {
  const parts = file.split('/');
  if (parts.length < 2) return 'other';

  const folder = normalize(parts[0]);

  if (['filme', 'movies', 'films'].includes(folder)) {
    return 'movie';
  }

  if (['serien', 'series', 'tv shows', 'tv series'].includes(folder)) {
    return 'series';
  }

  return 'other';
}

function title(file: string): string {
  const clean = (s: string) => s.replace(/[._]+/g, ' ');
  const name = clean(path.basename(file, path.extname(file)));
  const parts = file.split('/');

  return mediaCategory(file) === 'series'
    ? `📺 ${clean(parts[1] || '')} · ${name}`
    : `🎬 ${name}`;
}

async function library(): Promise<string[]> {
  const index = process.env.WATCH_MEDIA_INDEX_FILE
    || '/media-index/media-index.txt';

  const prefix = (
    process.env.WATCH_MEDIA_HOST_ROOT
    || '/media'
  ).replace(/\/+$/, '') + '/';

  const content = await fs.readFile(index, 'utf8');

  const files = content.split(/\r?\n/)
    .filter(p => p.startsWith(prefix))
    .map(p => p.slice(prefix.length))
    .filter(p => !/[\x00-\x1f\x7f\\]/.test(p))
    .filter(p => p.split('/').every(
      part => part && part !== '.' && part !== '..'
    ))
    .filter(p => /\.(mkv|mp4|avi|mov|webm|m4v)$/i.test(p));

  return [...new Set(files)];
}


function score(query: string, file: string): number {
  const full = normalize(file);
  const base = normalize(path.basename(file));
  const terms = normalize(query).split(' ').filter(Boolean);

  if (!terms.length || !terms.every(t => full.includes(t))) {
    return 0;
  }

  return (base.includes(normalize(query)) ? 2000 : 1000)
    + terms.filter(t => base.includes(t)).length * 100;
}

export async function searchLocalMedia(
  query: string,
  category = '',
  page = 1,
  pageSize = 40,
) {
  const matches = (await library())
    .filter(file => !category || mediaCategory(file) === category)
    .map(file => ({
      file,
      score: query ? score(query, file) : 1,
    }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score ||
      a.file.localeCompare(b.file, 'de', { numeric: true }));

  return {
    total: matches.length,
    page,
    pageSize,
    items: matches
      .slice((page - 1) * pageSize, page * pageSize)
      .map(({ file }) => ({
        file,
        title: title(file),
        category: mediaCategory(file),
        folder: path.dirname(file),
      })),
  };
}

async function randomMedia(exclude = ''): Promise<string> {
  const files = (await library()).filter(f => f !== exclude);

  const pool = files;

  while (pool.length) {
    const index = Math.floor(Math.random() * pool.length);
    const file = pool.splice(index, 1)[0];

    try {
      await resolveMediaSource(MEDIA_PREFIX + file);
      return file;
    } catch {
      // Stale index entry: try another file.
    }
  }

  throw new Error('Keine verfügbaren Medien gefunden.');
}

function assertQueueFree(context: CommandContext, bot: VoiceBot): void {
  const queue = context.voiceBotManager
    .getVideoQueue(bot.currentConfig.id)?.snapshot();

  if (queue?.current || queue?.upNext.length) {
    throw new Error('Bitte zuerst die normale Video-Warteschlange beenden/leeren.');
  }
}

type LocalManager = CommandContext['voiceBotManager'];
type LocalOptions = NonNullable<
  Parameters<LocalManager['startVideoStream']>[2]
>;

async function play(
  manager: LocalManager,
  bot: VoiceBot,
  file: string,
  options: LocalOptions = {},
): Promise<void> {
  const source = MEDIA_PREFIX + file;

  if (bot.videoStreaming) {
    await bot.setVideoSource(source);
  } else {
    await manager.startVideoStream(bot, source, {
      ...options,
      sourceMode: 'auto',
    });
  }
}

export async function playIndexedLocalMedia(
  manager: LocalManager,
  bot: VoiceBot,
  file: string,
  options: LocalOptions = {},
): Promise<void> {
  if (busy.has(bot)) {
    throw new Error('Ein Quellenwechsel läuft bereits.');
  }

  busy.add(bot);

  try {
    if (!(await library()).includes(file)) {
      throw new Error('Medium nicht im lokalen Medienindex gefunden.');
    }

    const queue = manager
      .getVideoQueue(bot.currentConfig.id)?.snapshot();

    if (queue?.current || queue?.upNext.length) {
      throw new Error(
        'Bitte zuerst die normale Video-Warteschlange beenden/leeren.'
      );
    }

    sessions.delete(bot);
    await play(manager, bot, file, options);
  } finally {
    busy.delete(bot);
  }
}

export async function handleWatch(
  context: CommandContext,
  bot: VoiceBot,
  userClid: number,
  args: string,
): Promise<void> {
  const query = args.trim();
  let selected = selections.get(bot);

  if (!selected) {
    selected = new Map();
    selections.set(bot, selected);
  }

  if (query.toLowerCase() === 'cancel') {
    selected.delete(userClid);
    await context.reply(bot, userClid, 'Auswahl verworfen.');
    return;
  }

  if (/^\d+$/.test(query)) {
    const selection = selected.get(userClid);
    const index = Number(query) - 1;

    if (!selection || selection.expires < Date.now()
        || !selection.files[index]) {
      await context.reply(bot, userClid, 'Keine gültige Auswahl.');
      return;
    }

    const file = selection.files[index];

    await playIndexedLocalMedia(
      context.voiceBotManager,
      bot,
      file,
      context.chatVideoSwitch(bot),
    );

    selected.delete(userClid);
    await context.reply(bot, userClid, `▶ ${title(file)}`);

    return;
  }

  let search = query;
  let category = '';

  if (/^film\s+/i.test(search)) {
    category = 'movie';
    search = search.replace(/^film\s+/i, '');
  } else if (/^serien?\s+/i.test(search)) {
    category = 'series';
    search = search.replace(/^serien?\s+/i, '');
  }

  if (!search) {
    await context.reply(bot, userClid,
      'Benutzung: !watch <Titel> | !watch film <Titel> | !watch serie <Titel>');
    return;
  }

  const matches = (
    await searchLocalMedia(search, category, 1, 8)
  ).items.map(item => item.file);

  if (!matches.length) {
    selected.delete(userClid);
    await context.reply(bot, userClid, 'Keine passenden Medien gefunden.');
    return;
  }

  selected.set(userClid, {
    files: matches,
    expires: Date.now() + 600000,
  });

  await context.reply(bot, userClid,
    matches.map((f, i) => `${i + 1}) ${title(f)}`).join('\n')
    + '\n\nAuswahl: !watch <Nummer>');
}

export async function handleLocalTv(
  context: CommandContext,
  bot: VoiceBot,
  userClid: number,
  args: string,
): Promise<void> {
  const action = args.trim().toLowerCase();

  if (action === 'stop') {
    const session = sessions.get(bot);
    const preparing = tvPending.has(bot);

    sessions.delete(bot);
    tvPending.delete(bot);

    if (preparing || (session &&
        (bot.videoStartPending ||
         (bot.videoStreaming &&
          bot.videoStreamStatus.source === MEDIA_PREFIX + session.current)))) {
      await bot.stopVideoStream(
        'manual',
        'TV beendet',
        { cancelPendingRequests: true }
      );
    }

    await context.reply(bot, userClid, 'TV beendet.');
    return;
  }

  if (busy.has(bot)) {
    throw new Error('Ein Quellenwechsel läuft bereits.');
  }

  if (action && action !== 'next') {
    await context.reply(bot, userClid,
      'Benutzung: !tv | !tv next | !tv stop');
    return;
  }

  assertQueueFree(context, bot);

  const previous = sessions.get(bot);

  if (previous && !action && bot.videoStreaming &&
      bot.videoStreamStatus.source === MEDIA_PREFIX + previous.current) {
    await context.reply(bot, userClid,
      `TV läuft: ${title(previous.current)}`);
    return;
  }

  busy.add(bot);
  tvPending.add(bot);
  const generation = bot.stopGeneration;

  try {
    const file = await randomMedia(previous?.current);

    if (!tvPending.has(bot) ||
        bot.stopGeneration !== generation) {
      return;
    }

    const session = { current: file, busy: true };
    sessions.set(bot, session);

    try {
      await play(
        context.voiceBotManager,
        bot,
        file,
        context.chatVideoSwitch(bot),
      );
      session.busy = false;
    } catch (err) {
      sessions.delete(bot);
      throw err;
    }

    if (sessions.get(bot) === session && tvPending.has(bot)) {
      await context.reply(bot, userClid, `TV: ${title(file)}`);
    }
  } finally {
    tvPending.delete(bot);
    busy.delete(bot);
  }
}

export async function advanceLocalTv(
  bot: VoiceBot,
  reason: string,
): Promise<boolean> {
  const session = sessions.get(bot);

  if (!session) return false;

  if (!bot.videoStreaming) {
    sessions.delete(bot);
    return false;
  }

  if (session.busy || busy.has(bot)) return true;

  if (bot.videoStreamStatus.source !== MEDIA_PREFIX + session.current) {
    sessions.delete(bot);
    return false;
  }

  if (reason !== 'source_ended') {
    sessions.delete(bot);
    return false;
  }

  session.busy = true;
  busy.add(bot);
  tvPending.add(bot);

  try {
    const file = await randomMedia(session.current);

    if (!bot.videoStreaming ||
        sessions.get(bot) !== session ||
        bot.videoStreamStatus.source !== MEDIA_PREFIX + session.current) {
      return false;
    }

    await bot.setVideoSource(MEDIA_PREFIX + file);
    session.current = file;

    bot.sendChannelMessage(`TV nächster Titel: ${title(file)}`);
    return true;
  } catch (err) {
    sessions.delete(bot);
    console.warn('[LocalTV] Quellenwechsel fehlgeschlagen:', err);
    return false;
  } finally {
    session.busy = false;
    tvPending.delete(bot);
    busy.delete(bot);
  }
}

export function clearLocalTv(bot: VoiceBot): void {
  tvPending.delete(bot);
  sessions.delete(bot);
}
