import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';

test('OpenSubsonic migration adds the song path and one settings row per server', () => {
  const directory = new URL('../../prisma/migrations/', import.meta.url);
  const entry = fs.readdirSync(directory).find((name) => name.includes('opensubsonic'));
  assert.ok(entry, 'an explicit OpenSubsonic migration must be shipped');
  const sql = fs.readFileSync(new URL(`${entry}/migration.sql`, directory), 'utf8');
  const result = execFileSync('python3', ['-c', `
import sqlite3, json, sys
connection = sqlite3.connect(':memory:')
connection.execute('CREATE TABLE "TsServerConfig" ("id" INTEGER PRIMARY KEY)')
connection.execute('INSERT INTO "TsServerConfig" ("id") VALUES (3)')
connection.execute('CREATE TABLE "Song" ("id" INTEGER PRIMARY KEY, "title" TEXT NOT NULL)')
connection.execute('INSERT INTO "Song" ("id", "title") VALUES (1, "Existing")')
connection.executescript(sys.stdin.read())
connection.execute('INSERT INTO "OpenSubsonicSettings" ("serverConfigId", "updatedAt") VALUES (3, "2026-12-16")')
print(json.dumps(connection.execute('SELECT "subsonicPath" FROM "Song" WHERE "id" = 1').fetchone()[0]))
print(json.dumps(connection.execute('SELECT "enabled", "serverConfigId" FROM "OpenSubsonicSettings"').fetchone()))
`], { input: sql, encoding: 'utf8' }).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(result[0], null);
  assert.deepEqual(result[1], [0, 3]);
});
