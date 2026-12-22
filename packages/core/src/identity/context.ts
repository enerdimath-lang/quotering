import type { Database, Tx } from '@quotering/db';
import type { z } from 'zod';
import type { Logger } from '../logger';
import type { JobQueue } from '../jobs';
import { accountEmailJob } from '../jobRegistry';

export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
/** How often a session's last-used time is written. Avoids a write on every request. */
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
export const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const RESET_PASSWORD_TTL_MS = 60 * 60 * 1000;
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IdentityDeps {
  db: Database;
  /** Emails are queued, and sent by the worker. */
  jobs: Pick<JobQueue, 'enqueue'>;
  logger: Logger;
  /** Origin of the web app, used to build links. */
  webOrigin: string;
  /** Overridable clock for tests. */
  now?: () => Date;
}

export interface RequestMeta {
  ip?: string | undefined;
  userAgent?: string | undefined;
}

export const clock = (deps: Pick<IdentityDeps, 'now'>): Date =>
  deps.now ? deps.now() : new Date();

type AccountEmail = z.infer<typeof accountEmailJob.schema>;

/** Queues an account email, in the caller's transaction when one is given. */
export async function queueAccountEmail(
  deps: Pick<IdentityDeps, 'jobs' | 'now'>,
  email: { kind: AccountEmail['kind']; id: string; tenantId?: string },
  tx?: Tx,
): Promise<void> {
  await deps.jobs.enqueue(
    accountEmailJob,
    {
      kind: email.kind,
      id: email.id,
      tenantId: email.tenantId ?? null,
      requestedAt: clock(deps).toISOString(),
    },
    tx ? { tx } : {},
  );
}
