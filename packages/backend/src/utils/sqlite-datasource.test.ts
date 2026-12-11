import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_SQLITE_CONNECTION_LIMIT,
  SQLITE_TRANSACTION_MAX_WAIT_MS,
  SQLITE_TRANSACTION_OPTIONS,
  isSqliteUrl,
  sqliteDatasourceUrl,
  sqlitePrismaClientOptions,
} from './sqlite-datasource.js';

describe('SQLite datasource URL', () => {
  it('defaults to the configured connection limit for a plain SQLite path', () => {
    const url = sqliteDatasourceUrl('file:./data/ts6webui.db');
    assert.equal(url, 'file:./data/ts6webui.db?connection_limit=2');
    assert.equal(DEFAULT_SQLITE_CONNECTION_LIMIT, 2);
  });

  it('preserves the database path exactly', () => {
    const url = sqliteDatasourceUrl('file:/var/lib/ts6/app.db');
    assert.ok(url.startsWith('file:/var/lib/ts6/app.db?'));
    assert.match(url, /connection_limit=2$/);
  });

  it('preserves unrelated query parameters', () => {
    const url = sqliteDatasourceUrl('file:./data/ts6webui.db?socket_timeout=20&cache=shared');
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    assert.equal(params.get('socket_timeout'), '20');
    assert.equal(params.get('cache'), 'shared');
    assert.equal(params.get('connection_limit'), '2');
  });

  it('respects an explicitly configured connection limit', () => {
    const explicit = 'file:./data/ts6webui.db?connection_limit=5';
    assert.equal(sqliteDatasourceUrl(explicit), explicit);

    const explicitWithOthers = 'file:./data/ts6webui.db?socket_timeout=20&connection_limit=7&cache=shared';
    assert.equal(sqliteDatasourceUrl(explicitWithOthers), explicitWithOthers);
  });

  it('does not add a second query parameter separator', () => {
    const url = sqliteDatasourceUrl('file:./data/ts6webui.db?socket_timeout=20');
    assert.equal(url.split('?').length, 2);
    assert.ok(!url.includes('?&'));
  });

  it('leaves a non-SQLite URL unchanged', () => {
    const postgres = 'postgresql://user:pw@host:5432/db?schema=public';
    assert.equal(sqliteDatasourceUrl(postgres), postgres);
  });

  it('recognises SQLite URLs', () => {
    assert.equal(isSqliteUrl('file:./data/x.db'), true);
    assert.equal(isSqliteUrl(':memory:'), true);
    assert.equal(isSqliteUrl('postgresql://host/db'), false);
  });
});

describe('SQLite Prisma client options', () => {
  it('bounds the pool and raises the interactive-transaction wait above the Prisma default', () => {
    const options = sqlitePrismaClientOptions('file:./data/ts6webui.db');
    assert.equal(options.datasourceUrl, 'file:./data/ts6webui.db?connection_limit=2');
    assert.deepEqual(options.transactionOptions, { maxWait: SQLITE_TRANSACTION_MAX_WAIT_MS });
    // Prisma's own default is 2000 ms, which bcrypt load on the event loop can exceed.
    assert.ok(SQLITE_TRANSACTION_MAX_WAIT_MS > 2_000);
  });

  it('keeps an operator-configured connection limit', () => {
    const explicit = 'file:./data/ts6webui.db?connection_limit=5';
    assert.equal(sqlitePrismaClientOptions(explicit).datasourceUrl, explicit);
  });

  it('does not set a transaction run-time timeout', () => {
    assert.equal('timeout' in sqlitePrismaClientOptions('file:./x.db').transactionOptions, false);
  });

  it('returns a fresh options object each time', () => {
    const a = sqlitePrismaClientOptions('file:./x.db');
    a.transactionOptions.maxWait = 1;
    assert.equal(SQLITE_TRANSACTION_OPTIONS.maxWait, SQLITE_TRANSACTION_MAX_WAIT_MS);
    assert.equal(sqlitePrismaClientOptions('file:./x.db').transactionOptions.maxWait, SQLITE_TRANSACTION_MAX_WAIT_MS);
  });
});
