import { createLogger, JobQueue, systemPingJob } from '@quotering/core';
import { testUrls } from '@quotering/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerHandlers } from '../src/handlers';

let jobs: JobQueue;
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
});

describe('worker', () => {
  it('processes the queue health ping end to end', async () => {
    const debug = vi.spyOn(logger, 'debug');
    await registerHandlers({ jobs, logger });
    await jobs.enqueue(systemPingJob, { sentAt: new Date().toISOString() });
    await vi.waitFor(
      () =>
        expect(debug).toHaveBeenCalledWith(
          expect.objectContaining({ lagMs: expect.any(Number) }),
          'Queue ping',
        ),
      { timeout: 10_000 },
    );
  });
});
