import { randomBytes } from 'node:crypto';
import { APP_ROLE_NAME, createDatabase, createPool, withoutTenant } from '@quotering/db';
import { testUrls } from '@quotering/db/testing';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createLogger, defineJob, installJobQueue, JobQueue, type JobHandler } from '../src/index';

const suffix = randomBytes(4).toString('hex');
const schema = z.object({ value: z.string().max(40) });

const okJob = defineJob({ name: `test.ok.${suffix}`, schema, retryLimit: 0 });
const flakyJob = defineJob({
  name: `test.flaky.${suffix}`,
  schema,
  retryLimit: 2,
  retryDelaySeconds: 1,
});
const doomedJob = defineJob({
  name: `test.doomed.${suffix}`,
  schema,
  retryLimit: 1,
  retryDelaySeconds: 1,
});
const txJob = defineJob({ name: `test.tx.${suffix}`, schema, retryLimit: 0 });
const onceJob = defineJob({
  name: `test.once.${suffix}`,
  schema,
  retryLimit: 0,
  policy: 'exclusive',
});

let queue: JobQueue;
let pool: pg.Pool;

beforeAll(async () => {
  const { adminUrl, appUrl } = testUrls();
  await installJobQueue({
    adminUrl,
    appRole: APP_ROLE_NAME,
    jobs: [okJob, flakyJob, doomedJob, txJob, onceJob],
  });
  pool = createPool(appUrl, { max: 2 });
  queue = new JobQueue({
    connectionString: appUrl,
    logger: createLogger({ name: 'test', level: 'silent' }),
    pollingIntervalSeconds: 0.5,
  });
  await queue.start();
});

afterAll(async () => {
  await queue.stop();
  await pool.end();
});

describe('defineJob', () => {
  it('rejects unsafe names', () => {
    expect(() => defineJob({ name: 'bad name;', schema })).toThrow(/Invalid job name/);
  });
});

describe('job queue', () => {
  it('reports healthy when installed', async () => {
    expect(await queue.isHealthy()).toBe(true);
  });

  it('delivers an enqueued job to its handler', async () => {
    const handler = vi.fn<JobHandler<{ value: string }>>(async () => undefined);
    await queue.work(okJob, handler);
    const id = await queue.enqueue(okJob, { value: 'hello' });
    expect(id).toBeTruthy();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(handler.mock.calls[0]?.[0]).toEqual({ value: 'hello' });
    expect(handler.mock.calls[0]?.[1]).toMatchObject({ id, attempt: 0 });
  });

  it('rejects a payload that does not match the schema before it is stored', async () => {
    await expect(
      queue.enqueue(okJob, { value: 123 } as unknown as { value: string }),
    ).rejects.toThrow();
  });

  it('retries a failing job and succeeds on a later attempt', async () => {
    const attempts: number[] = [];
    await queue.work(flakyJob, async (_data, context) => {
      attempts.push(context.attempt);
      if (context.attempt === 0) throw new Error('temporary');
    });
    await queue.enqueue(flakyJob, { value: 'retry-me' });
    await vi.waitFor(() => expect(attempts).toEqual([0, 1]), { timeout: 15_000 });
    expect(await queue.peekDeadLetters(flakyJob)).toHaveLength(0);
  });

  it('moves a job to the dead-letter queue after the last attempt', async () => {
    const handler = vi.fn(async () => {
      throw new Error('always fails');
    });
    await queue.work(doomedJob, handler);
    await queue.enqueue(doomedJob, { value: 'doomed' });
    await vi.waitFor(
      async () => {
        const dead = await queue.peekDeadLetters(doomedJob);
        expect(dead.map((d) => d.data)).toEqual([{ value: 'doomed' }]);
      },
      { timeout: 18_000, interval: 500 },
    );
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('only delivers a job enqueued in a transaction if the transaction commits', async () => {
    const seen: string[] = [];
    await queue.work(txJob, async (data) => {
      seen.push(data.value);
    });
    const db = createDatabase(pool);

    await expect(
      withoutTenant(db, async (tx) => {
        await queue.enqueue(txJob, { value: 'rolled-back' }, { tx });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    await withoutTenant(db, async (tx) => {
      await queue.enqueue(txJob, { value: 'committed' }, { tx });
    });

    await vi.waitFor(() => expect(seen).toContain('committed'), { timeout: 10_000 });
    // Give a wrongly persisted job time to show up before asserting it never does.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(seen).toEqual(['committed']);
  });

  it('collapses jobs that share a singleton key on an exclusive queue', async () => {
    const key = `once-${suffix}`;
    const startAfter = new Date(Date.now() + 60_000);
    const first = await queue.enqueue(onceJob, { value: 'a' }, { singletonKey: key, startAfter });
    const second = await queue.enqueue(onceJob, { value: 'b' }, { singletonKey: key, startAfter });
    expect(first).toBeTruthy();
    expect(second).toBeNull();
    const other = await queue.enqueue(
      onceJob,
      { value: 'c' },
      { singletonKey: `${key}-2`, startAfter },
    );
    expect(other).toBeTruthy();
  });
});
