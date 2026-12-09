import { closeSync, fchmodSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename } from 'node:path';

export function statusFixture(directory) {
  function atomicStatus(name, value, mode) {
    const temp = `${directory}/${name}.tmp`;
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(value));
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, `${directory}/${name}`);
  }

  function write(state) {
    const publicStatus = { mode: 'private-beta', daveReady: true, state };
    atomicStatus('private-beta-status.json', { ...publicStatus, events: [] }, 0o600);
    atomicStatus('host-status.json', publicStatus, 0o644);
  }

  const hold = setInterval(() => {}, 1000);
  process.once('SIGTERM', () => {
    write('stopped');
    clearInterval(hold);
  });
  write('running');
}

export function smokeFixture() {
  const require = createRequire(import.meta.url);
  const { OpusEncoder } = require('@discordjs/opus');
  const dave = require('@snazzah/davey');
  const encoder = new OpusEncoder(48000, 1);
  if (encoder.encode(Buffer.alloc(960 * 2)).length === 0 || typeof dave.DAVESession !== 'function') {
    throw new Error('synthetic native smoke failed');
  }
  console.log('native-dave');
}

switch (basename(process.argv[1] ?? '')) {
  case 'private-beta-mount-probe.ts':
    statusFixture('evidence');
    break;
  case 'smoke-deps.ts':
    smokeFixture();
    break;
}
