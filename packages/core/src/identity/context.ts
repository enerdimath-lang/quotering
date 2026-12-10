import type { Database } from '@quotering/db';
import type { Logger } from '../logger';
import type { Mailer } from './mailer';

export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
/** How often a session's last-used time is written. Avoids a write on every request. */
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
export const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const RESET_PASSWORD_TTL_MS = 60 * 60 * 1000;
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IdentityDeps {
  db: Database;
  mailer: Mailer;
  logger: Logger;
  /** Origin of the web app, used to build links in emails. */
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

/** Mail failures must not fail the request that triggered them; the user can ask again. */
export async function sendMailSafely(deps: IdentityDeps, send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (error) {
    deps.logger.error({ err: error }, 'Could not send email');
  }
}
