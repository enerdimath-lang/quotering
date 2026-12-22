import {
  accountEmailJob,
  createLogger,
  identityPurgeJob,
  JobQueue,
  MemoryMailer,
  MockAiProvider,
  MemoryStorage,
  MockSender,
  systemPingJob,
} from '@quotering/core';
import { createDatabase, createPool, newId } from '@quotering/db';
import { testUrls, withAdmin } from '@quotering/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerHandlers } from '../src/handlers';

let jobs: JobQueue;
const pool = createPool(testUrls().appUrl, { max: 2 });
const db = createDatabase(pool);
const mailer = new MemoryMailer();
const logger = createLogger({ name: 'worker-test', level: 'silent' });

beforeAll(async () => {
  jobs = new JobQueue({
    connectionString: testUrls().appUrl,
    logger,
    pollingIntervalSeconds: 0.5,
  });
  await jobs.start();
});

afterAll(async () => {
  await jobs.stop();
  await pool.end();
});

describe('worker', () => {
  it('processes the queue health ping end to end', async () => {
    const debug = vi.spyOn(logger, 'debug');
    await registerHandlers({
      jobs,
      logger,
      db,
      sender: new MockSender(),
      mailer,
      whatsappEnabled: false,
      ai: new MockAiProvider(),
      calendar: null,
      credentialsKey: null,
      storage: new MemoryStorage(),
      fileKey: Buffer.alloc(32, 1),
      webOrigin: 'http://localhost:5173',
      apiUrl: 'http://localhost:4000',
      crm: null,
      integrationKey: null,
    });
    await jobs.enqueue(systemPingJob, {});
    await vi.waitFor(() => expect(debug).toHaveBeenCalledWith('Queue ping'), { timeout: 10_000 });
  });

  it('emails a link that was not in the queue, and tries again when the mail server fails', async () => {
    const userId = newId();
    const email = `mail-${userId}@example.test`;
    await withAdmin((admin) =>
      admin.query(
        "insert into users (id, email, name, password_hash) values ($1, $2, 'Mail Test', 'x')",
        [userId, email],
      ),
    );
    const failing = vi.spyOn(mailer, 'send').mockRejectedValueOnce(new Error('mail server down'));
    await jobs.enqueue(accountEmailJob, {
      kind: 'verify_email',
      id: userId,
      tenantId: null,
      requestedAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(mailer.last(email)?.text).toContain('/verify-email?token='), {
      timeout: 40_000,
      interval: 250,
    });
    expect(failing.mock.calls.length).toBeGreaterThanOrEqual(2);
  }, 45_000);

  it('removes expired sessions and leaves live ones', async () => {
    const userId = newId();
    const expired = newId();
    const live = newId();
    await withAdmin(async (admin) => {
      await admin.query(
        "insert into users (id, email, name, password_hash) values ($1, $2, 'Purge Test', 'x')",
        [userId, `purge-${userId}@example.test`],
      );
      const insert =
        'insert into sessions (id, user_id, token_hash, last_used_at, expires_at, absolute_expires_at) values ($1, $2, $3, now(), $4, $5)';
      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 3_600_000);
      await admin.query(insert, [expired, userId, `h-${expired}`, past, future]);
      await admin.query(insert, [live, userId, `h-${live}`, future, future]);
    });

    await jobs.enqueue(identityPurgeJob, {});
    await vi.waitFor(
      async () => {
        const rows = await withAdmin((admin) =>
          admin.query('select id from sessions where user_id = $1', [userId]),
        );
        expect(rows.rows.map((row: { id: string }) => row.id)).toEqual([live]);
      },
      { timeout: 10_000, interval: 250 },
    );
  });
});
