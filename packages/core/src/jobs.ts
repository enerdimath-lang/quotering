import { sql, type Tx } from '@quotering/db';
import { fromDrizzle, PgBoss } from 'pg-boss';
import type { z } from 'zod';
import type { Logger } from './logger';
import { withoutBoundValues } from './redact';

/** Schema that holds the queue tables. Separate from application data. */
export const JOB_SCHEMA = 'pgboss';

export interface JobDefinition<T> {
  /** Queue name, `area.action`. Letters, digits, dots, dashes and underscores. */
  name: string;
  /** Payloads hold ids, not personal data. Validated on enqueue and again before handling. */
  schema: z.ZodType<T>;
  /** Attempts after the first before the job moves to the dead-letter queue. */
  retryLimit?: number;
  /** Seconds before the first retry. Later retries back off exponentially. */
  retryDelaySeconds?: number;
  /** Seconds a single attempt may run before it counts as failed. */
  expireInSeconds?: number;
  /**
   * `exclusive` allows one queued or running job per singleton key, which makes enqueueing
   * idempotent. `standard` (the default) places no limit.
   */
  policy?: 'standard' | 'exclusive';
}

export function defineJob<T>(definition: JobDefinition<T>): JobDefinition<T> {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(definition.name)) {
    throw new Error(`Invalid job name: ${definition.name}`);
  }
  return definition;
}

export const deadLetterName = (name: string) => `${name}.dead`;

export interface InstallOptions {
  /** Privileged connection string. Queue tables are created by this role. */
  adminUrl: string;
  appRole: string;
  jobs: ReadonlyArray<JobDefinition<unknown>>;
}

/**
 * Creates or upgrades the queue schema and the queues, then grants the application role access to
 * use them. Run as part of `npm run db:migrate`; the application itself never changes schema.
 */
export async function installJobQueue(options: InstallOptions): Promise<void> {
  const boss = new PgBoss({
    connectionString: options.adminUrl,
    schema: JOB_SCHEMA,
    supervise: false,
    schedule: false,
    max: 2,
  });
  boss.on('error', () => undefined);
  await boss.start();
  try {
    for (const job of options.jobs) {
      const deadLetter = deadLetterName(job.name);
      await ensureQueue(boss, deadLetter, { retryLimit: 0 });
      await ensureQueue(boss, job.name, {
        policy: job.policy ?? 'standard',
        retryLimit: job.retryLimit ?? 5,
        retryDelay: job.retryDelaySeconds ?? 5,
        retryBackoff: true,
        expireInSeconds: job.expireInSeconds ?? 300,
        deadLetter,
      });
    }
    const role = `"${options.appRole.replace(/"/g, '""')}"`;
    const db = boss.getDb();
    await db.executeSql(`grant usage on schema ${JOB_SCHEMA} to ${role}`);
    await db.executeSql(
      `grant select, insert, update, delete on all tables in schema ${JOB_SCHEMA} to ${role}`,
    );
    await db.executeSql(`grant usage, select on all sequences in schema ${JOB_SCHEMA} to ${role}`);
    await db.executeSql(`grant execute on all functions in schema ${JOB_SCHEMA} to ${role}`);
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

type QueueSettings = NonNullable<Parameters<PgBoss['createQueue']>[1]>;

async function ensureQueue(boss: PgBoss, name: string, settings: QueueSettings): Promise<void> {
  const existing = await boss.getQueue(name);
  if (existing) {
    // A queue's policy is fixed when it is created.
    const { policy: _policy, ...changeable } = settings;
    await boss.updateQueue(name, changeable);
  } else {
    await boss.createQueue(name, settings);
  }
}

export interface EnqueueOptions {
  /**
   * On a queue with the `exclusive` policy, a second job with the same key is dropped while the
   * first is queued or running, and `enqueue` returns null.
   */
  singletonKey?: string;
  /** Earliest time the job may run. */
  startAfter?: Date;
  /**
   * An open transaction. The job becomes visible only if that transaction commits, so a record and
   * its job are created together or not at all.
   */
  tx?: Tx;
}

export interface JobContext {
  id: string;
  /** 0 on the first attempt. */
  attempt: number;
  signal: AbortSignal;
}

export type JobHandler<T> = (data: T, context: JobContext) => Promise<void>;

export interface JobQueueOptions {
  connectionString: string;
  logger: Logger;
  /** Run maintenance and scheduled jobs. True in the worker, false in the API. */
  supervise?: boolean;
  max?: number;
  pollingIntervalSeconds?: number;
}

export class JobQueue {
  private readonly boss: PgBoss;
  private readonly logger: Logger;
  private readonly pollingIntervalSeconds: number;
  private started = false;

  constructor(options: JobQueueOptions) {
    this.logger = options.logger;
    this.pollingIntervalSeconds = options.pollingIntervalSeconds ?? 2;
    this.boss = new PgBoss({
      connectionString: options.connectionString,
      schema: JOB_SCHEMA,
      migrate: false,
      createSchema: false,
      supervise: options.supervise ?? false,
      schedule: options.supervise ?? false,
      max: options.max ?? 4,
    });
    this.boss.on('error', (error: unknown) => {
      this.logger.error({ event: 'queue.error', err: error }, 'Job queue error');
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.boss.start();
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    await this.boss.stop({ graceful: true, timeout: 15_000, close: true });
  }

  /** True when the queue schema is installed and reachable. Used by the readiness check. */
  async isHealthy(): Promise<boolean> {
    try {
      return this.started && (await this.boss.isInstalled());
    } catch {
      return false;
    }
  }

  async enqueue<T>(
    job: JobDefinition<T>,
    data: T,
    options: EnqueueOptions = {},
  ): Promise<string | null> {
    const payload = job.schema.parse(data) as object;
    return this.boss.send(job.name, payload, {
      ...(options.singletonKey ? { singletonKey: options.singletonKey } : {}),
      ...(options.startAfter ? { startAfter: options.startAfter } : {}),
      ...(options.tx ? { db: fromDrizzle(options.tx, sql) } : {}),
    });
  }

  /**
   * Runs a job on a cron schedule (UTC). Safe to call on every start: the schedule is replaced,
   * and however many workers run, each tick produces one job. Requires `supervise: true`.
   */
  async schedule<T>(job: JobDefinition<T>, cron: string, data: T): Promise<void> {
    await this.boss.schedule(job.name, cron, job.schema.parse(data) as object, { tz: 'UTC' });
  }

  /**
   * Registers a handler. A thrown error fails the attempt; the queue retries with backoff and
   * moves the job to the dead-letter queue after the last attempt. A payload that does not match
   * the schema can never succeed, so it is failed without the handler running.
   */
  async work<T>(job: JobDefinition<T>, handler: JobHandler<T>): Promise<void> {
    await this.boss.work<unknown>(
      job.name,
      { batchSize: 1, pollingIntervalSeconds: this.pollingIntervalSeconds },
      async (jobs) => {
        for (const item of jobs) {
          const parsed = job.schema.safeParse(item.data);
          if (!parsed.success) {
            this.logger.error(
              { event: 'job.invalid_payload', job: job.name, jobId: item.id },
              'Job payload failed validation',
            );
            throw new Error('Job payload failed validation');
          }
          const startedAt = Date.now();
          this.logger.debug(
            { event: 'job.started', job: job.name, jobId: item.id, attempt: item.retryCount },
            'Job started',
          );
          try {
            await handler(parsed.data, {
              id: item.id,
              attempt: item.retryCount,
              signal: item.signal,
            });
            this.logger.info(
              {
                event: 'job.completed',
                job: job.name,
                jobId: item.id,
                durationMs: Date.now() - startedAt,
              },
              'Job completed',
            );
          } catch (error) {
            this.logger.warn(
              {
                event: 'job.attempt_failed',
                job: job.name,
                jobId: item.id,
                attempt: item.retryCount,
                durationMs: Date.now() - startedAt,
                err: error,
              },
              'Job attempt failed',
            );
            // The queue stores what is thrown with the failed job.
            throw withoutBoundValues(error);
          }
        }
      },
    );
  }

  /** Number of jobs waiting in a queue's dead-letter queue. */
  async deadLetterCount(job: JobDefinition<unknown>): Promise<number> {
    const stats = await this.boss.getQueue(deadLetterName(job.name));
    return stats ? Number((stats as { queuedCount?: number }).queuedCount ?? 0) : 0;
  }

  /** Fetches dead-lettered jobs without completing them. For operations views and tests. */
  async peekDeadLetters<T>(
    job: JobDefinition<T>,
    limit = 20,
  ): Promise<Array<{ id: string; data: T }>> {
    const rows = await this.boss
      .getDb()
      .executeSql(
        `select id, data from ${JOB_SCHEMA}.job where name = $1 and state = 'created' order by created_on limit $2`,
        [deadLetterName(job.name), limit],
      );
    return rows.rows as Array<{ id: string; data: T }>;
  }
}
