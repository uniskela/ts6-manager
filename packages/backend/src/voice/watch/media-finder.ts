import fs from 'fs';
import path from 'path';

export type WatchMediaMatch = {
  path: string;
  name: string;
  score: number;
};

const VIDEO_EXTENSIONS = ['.mkv', '.mp4', '.avi', '.mov', '.webm', '.m4v'];

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\.\_\-\[\]\(\)\{\}:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isVideoFile(filePath: string): boolean {
  return VIDEO_EXTENSIONS.includes(path.extname(filePath).toLowerCase());
}

function toContainerPath(hostPath: string): string {
  const hostRoot = process.env.WATCH_MEDIA_HOST_ROOT || '/media';
  const containerRoot = process.env.WATCH_MEDIA_ROOT || '/media';

  if (hostPath.startsWith(hostRoot + '/')) {
    return containerRoot + hostPath.slice(hostRoot.length);
  }

  return hostPath;
}

function scoreCandidate(query: string, filePath: string): number {
  const q = normalize(query);
  const base = normalize(path.basename(filePath));
  const full = normalize(filePath);

  if (!q) return 0;

  if (base.includes(q)) return 2000 - Math.min(base.length, 800);
  if (full.includes(q)) return 1200 - Math.min(full.length / 10, 500);

  const terms = q.split(' ').filter(Boolean);
  let score = 0;

  for (const term of terms) {
    if (base.includes(term)) score += 150;
    else if (full.includes(term)) score += 60;
  }

  if (terms.length > 0 && terms.every(t => base.includes(t) || full.includes(t))) {
    score += 500;
  }

  return score;
}

export async function findWatchMedia(query: string): Promise<WatchMediaMatch[]> {
  const indexFile = process.env.WATCH_MEDIA_INDEX_FILE || '/media-index/media-index.txt';

  const q = query.trim();
  if (!q) return [];

  if (!fs.existsSync(indexFile)) {
    throw new Error(`Watch index fehlt: ${indexFile}`);
  }

  const content = fs.readFileSync(indexFile, 'utf8');

  return content
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
    .filter(isVideoFile)
    .map(toContainerPath)
    .map(filePath => ({
      path: filePath,
      name: path.basename(filePath),
      score: scoreCandidate(q, filePath),
    }))
    .filter(m => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
}
