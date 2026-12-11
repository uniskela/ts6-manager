/**
 * Interactive-transaction wait under the production SQLite pool.
 *
 * With a pool of two, an interactive transaction may have to queue for a
 * connection. Those connections are released only when the event loop lets
 * the transactions holding them finish, and password hashing (bcryptjs) runs
 * on the event loop. On a slow or busy host the queue therefore regularly
 * exceeds Prisma's 2 second default `maxWait`, and the request fails with
 * P2028 ("Unable to start a transaction in the given time"):
 *
 *   - login and refresh answer HTTP 500;
 *   - an administrative disable fails and the target's refresh tokens stay
 *     usable.
 *
 * These tests hold both pooled connections for longer than that default, so
 * the outcome does not depend on host speed.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { recordLocalSuccess } from '../audit/index.js';
import {
  DEFAULT_SQLITE_CONNECTION_LIMIT,
  SQLITE_TRANSACTION_MAX_WAIT_MS,
} from '../utils/sqlite-datasource.js';
import { openSqliteAuthApp } from './test-support/sqlite-auth-app.js';
import type { AuthTestHooks } from './auth.routes.js';

/**
 * Longer than Prisma's 2000 ms default wait, and short enough that the
 * transaction blocked behind the holder still gets through BEGIN.
 */
const HOLD_MS = 3_500;

type Fixture = Awaited<ReturnType<typeof openSqliteAuthApp>>;

/**
 * Occupy every pooled connection for HOLD_MS, the way a stalled transaction
 * does in production: SQLite serialises interactive transactions, so one
 * transaction stays open (its callback is waiting on the event loop) and the
 * next one holds the second connection while it waits in BEGIN. Any further
 * transaction must queue for a connection.
 *
 * Resolves once the pool is verifiably exhausted; `released` settles when the
 * holders have committed.
 */
async function holdPool(prisma: Fixture['prisma']): Promise<{ released: Promise<unknown> }> {
  assert.equal(DEFAULT_SQLITE_CONNECTION_LIMIT, 2, 'holdPool assumes the production pool of two');
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const open = prisma.$transaction(async () => {
    markStarted();
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
  });
  await started;
  // Takes the second connection and waits in BEGIN until `open` commits.
  const blocked = prisma.$transaction(async () => {});
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Precondition: no connection is free, so a short wait must time out.
  await assert.rejects(
    prisma.$transaction(async () => {}, { maxWait: 300 }),
    (err: { code?: string }) => err.code === 'P2028',
    'the pool was not exhausted; the test would not exercise the transaction wait',
  );
  return { released: Promise.all([open, blocked]) };
}

describe(`SQLite interactive-transaction wait (pool ${DEFAULT_SQLITE_CONNECTION_LIMIT})`, { timeout: 120_000 }, () => {
  it('waits longer than the held pool', () => {
    assert.ok(SQLITE_TRANSACTION_MAX_WAIT_MS > HOLD_MS + 1_000);
  });

  it('a login that queues behind a busy pool succeeds instead of returning 500', async () => {
    const fixture = await openSqliteAuthApp(DEFAULT_SQLITE_CONNECTION_LIMIT);
    try {
      let held: { released: Promise<unknown> } | undefined;
      // Fill the pool after the password check, right before the mint transaction.
      const hooks: AuthTestHooks = {
        afterPasswordVerified: async () => { held = await holdPool(fixture.prisma); },
      };
      fixture.app.locals.authTestHooks = hooks;

      const response = await fetch(`${fixture.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'test-password' }),
      });
      const body = await response.json() as { refreshToken?: string };
      await held?.released;

      assert.ok(held, 'the pool was not held during login');
      assert.deepEqual(fixture.errors, [], 'the login transaction failed to start');
      assert.equal(response.status, 200);
      assert.ok(body.refreshToken);
      assert.equal(await fixture.prisma.refreshToken.count({ where: { token: body.refreshToken } }), 1);
    } finally {
      delete fixture.app.locals.authTestHooks;
      await fixture.close();
    }
  });

  // The users route reads the actor through authMiddleware before its
  // transaction, and that plain query already waits for the pool. Call the
  // shared audited write directly, with the route's disable mutation, so the
  // transaction itself is what queues.
  it('an audited admin disable that queues behind a busy pool still revokes every refresh token', async () => {
    const fixture = await openSqliteAuthApp(DEFAULT_SQLITE_CONNECTION_LIMIT);
    try {
      await fixture.prisma.refreshToken.createMany({
        data: ['s-1', 's-2', 's-3'].map((token) => ({
          token, family: token, userId: 1, expiresAt: new Date(Date.now() + 86_400_000),
        })),
      });

      const held = await holdPool(fixture.prisma);
      const disabled = recordLocalSuccess(
        fixture.prisma,
        { actor: { id: 2, username: 'operator' }, action: 'user.update', target: { type: 'user', id: 1 } },
        async (tx) => {
          await tx.user.update({ where: { id: 1 }, data: { enabled: false } });
          await tx.refreshToken.deleteMany({ where: { userId: 1 } });
        },
      );
      const [outcome] = await Promise.allSettled([disabled, held.released]);

      assert.equal(outcome.status, 'fulfilled', `the admin transaction failed: ${
        outcome.status === 'rejected' ? String((outcome.reason as { code?: string }).code ?? outcome.reason) : ''}`);
      assert.equal(await fixture.prisma.refreshToken.count({ where: { userId: 1 } }), 0);
      const user = await fixture.prisma.user.findUnique({ where: { id: 1 } });
      assert.equal(user?.enabled, false);
      assert.equal(await fixture.prisma.adminAuditEvent.count({
        where: { action: 'user.update', outcome: 'success' },
      }), 1);
    } finally {
      await fixture.close();
    }
  });
});
