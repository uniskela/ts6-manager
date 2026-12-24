import fs from 'node:fs/promises';
import path from 'node:path';

export const MEDIA_PREFIX = 'media://';

const extensions = new Set([
  '.mkv', '.mp4', '.avi', '.mov', '.webm', '.m4v',
]);

function mediaRoot(): string {
  const root = process.env.LOCAL_VIDEO_ROOT;
  if (!root) throw new Error('LOCAL_VIDEO_ROOT is not configured');
  return path.resolve(root);
}

// TS6_LOCAL_READINESS_V2
export async function resolveMediaSource(source: string): Promise<string> {
  const rel = source.slice(MEDIA_PREFIX.length);

  if (
    !source.startsWith(MEDIA_PREFIX) ||
    !rel ||
    rel.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(rel) ||
    rel.split('/').some(p => !p || p === '.' || p === '..') ||
    !extensions.has(path.extname(rel).toLowerCase())
  ) {
    throw new Error('Invalid local media source');
  }

  const root = await fs.realpath(mediaRoot());
  const file = await fs.realpath(path.join(root, rel));
  const relative = path.relative(root, file);

  if (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative) ||
    !(await fs.stat(file)).isFile()
  ) {
    throw new Error('Media source outside permitted directory');
  }

  return file;
}

export async function portableMediaSource(source: string): Promise<string | null> {
  if (!process.env.LOCAL_VIDEO_ROOT || !path.isAbsolute(source)) {
    return null;
  }

  const root = await fs.realpath(mediaRoot());
  const relative = path.relative(root, source);

  if (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }

  const portable = MEDIA_PREFIX + relative.split(path.sep).join('/');
  await resolveMediaSource(portable);
  return portable;
}
