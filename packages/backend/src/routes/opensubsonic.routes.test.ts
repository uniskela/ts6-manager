import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import express, { type Express } from 'express';
import { errorHandler } from '../middleware/error-handler.js';
import { encrypt } from '../utils/crypto.js';
import { setOpenSubsonicFetchForTests } from '../voice/audio/opensubsonic.js';
import { openSubsonicRoutes } from './opensubsonic.routes.js';

interface Row {
  serverConfigId: number;
  enabled: boolean;
  url: string | null;
  username: string | null;
  password: string | null;
  musicFolder: string | null;
}

function app() {
  const rows = new Map<number, Row>();
  const songs: Array<Record<string, unknown>> = [];
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    req.user = { id: 1, role: 'admin', username: 'admin' };
    next();
  });
  server.locals.prisma = {
    openSubsonicSettings: {
      findUnique: async ({ where }: { where: { serverConfigId: number } }) => rows.get(where.serverConfigId) ?? null,
      create: async ({ data }: { data: Row }) => {
        rows.set(data.serverConfigId, data);
        return data;
      },
      update: async ({ where, data }: { where: { serverConfigId: number }; data: Omit<Row, 'serverConfigId'> }) => {
        const next = { ...rows.get(where.serverConfigId)!, ...data };
        rows.set(where.serverConfigId, next);
        return next;
      },
    },
    song: {
      findFirst: async ({ where }: { where: { serverConfigId: number; filePath: string } }) =>
        songs.find((song) => song.serverConfigId === where.serverConfigId && song.filePath === where.filePath) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: songs.length + 1, ...data };
        songs.push(row);
        return row;
      },
    },
  };
  server.use('/servers/:configId/opensubsonic', openSubsonicRoutes);
  server.use(errorHandler);
  return { server, rows, songs };
}

async function request(server: Express, method: string, route: string, body?: unknown) {
  const listener = server.listen(0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

const saved = {
  enabled: true,
  url: 'http://192.0.2.10:4533',
  username: 'alice',
  password: '',
  musicFolder: '',
};

afterEach(() => {
  setOpenSubsonicFetchForTests(null);
});

describe('OpenSubsonic settings', () => {
  it('saves a server and never returns the password', async () => {
    const fixture = app();
    const res = await request(fixture.server, 'PUT', '/servers/3/opensubsonic/settings', { ...saved, password: 'topsecret' });
    assert.equal(res.status, 200);
    assert.equal(res.body.hasPassword, true);
    assert.equal(JSON.stringify(res.body).includes('topsecret'), false);
    assert.equal(fixture.rows.get(3)?.password?.startsWith('enc:'), true);
    const again = await request(fixture.server, 'PUT', '/servers/3/opensubsonic/settings', saved);
    assert.equal(again.status, 200);
    assert.equal(fixture.rows.get(3)?.password?.startsWith('enc:'), true);
  });

  it('rejects a loopback server and a blank search', async () => {
    const fixture = app();
    const loopback = await request(fixture.server, 'PUT', '/servers/3/opensubsonic/settings', {
      ...saved, url: 'http://127.0.0.1:4533', password: 'topsecret',
    });
    assert.equal(loopback.status, 400);
    fixture.rows.set(3, { serverConfigId: 3, enabled: true, url: 'http://192.0.2.10:4533', username: 'alice', password: encrypt('topsecret'), musicFolder: null });
    const search = await request(fixture.server, 'POST', '/servers/3/opensubsonic/search', { query: '  ' });
    assert.equal(search.status, 400);
    assert.match(search.body.error, /search term/);
  });

  it('reports a clear error when Navidrome does not answer', async () => {
    const fixture = app();
    fixture.rows.set(3, { serverConfigId: 3, enabled: false, url: 'http://192.0.2.10:4533', username: 'alice', password: encrypt('topsecret'), musicFolder: null });
    setOpenSubsonicFetchForTests(async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    const res = await request(fixture.server, 'POST', '/servers/3/opensubsonic/test');
    assert.equal(res.status, 502);
    assert.match(res.body.error, /not reachable/);
    assert.equal(String(res.body.error).includes('192.0.2.10'), false);
  });
});
