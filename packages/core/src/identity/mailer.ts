import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransport, type Transporter } from 'nodemailer';
import type { AppConfig } from '../config';

export interface Mail {
  to: string;
  subject: string;
  /** Plain text. Emails carry one link and a sentence of context; no HTML is needed. */
  text: string;
}

/** Outbound email. Implementations must not log the body: it contains single-use links. */
export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Keeps mail in memory. For tests. */
export class MemoryMailer implements Mailer {
  readonly sent: Mail[] = [];
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail);
  }
  last(to?: string): Mail | undefined {
    return [...this.sent].reverse().find((m) => !to || m.to === to);
  }
}

/**
 * Writes each mail to a file instead of sending it. For local development without an SMTP server:
 * open the newest file in the folder to find the link.
 */
export class FileMailer implements Mailer {
  private counter = 0;
  constructor(private readonly directory: string) {}
  async send(mail: Mail): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    this.counter += 1;
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${this.counter}.txt`;
    const content = `To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`;
    await writeFile(join(this.directory, name), content, 'utf8');
  }
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  constructor(
    smtpUrl: string,
    private readonly from: string,
  ) {
    // The library waits minutes by default, far longer than the job that sends mail may run. A
    // send that outlives its job is retried while still in flight, and the mail arrives twice.
    this.transport = createTransport({
      url: smtpUrl,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
  }
  async send(mail: Mail): Promise<void> {
    await this.transport.sendMail({
      from: this.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
    });
  }
}

/** The mailer the configuration asks for: SMTP, or files in a folder during development. */
export function createMailer(config: AppConfig): Mailer {
  return config.SMTP_URL
    ? new SmtpMailer(config.SMTP_URL, config.MAIL_FROM)
    : new FileMailer(config.MAIL_OUTBOX_DIR);
}

const footer = '\n\nIf you did not expect this email, you can ignore it.\n\nQuoteRing';

export const mailTemplates = {
  verifyEmail: (to: string, link: string): Mail => ({
    to,
    subject: 'Confirm your email address',
    text: `Confirm your email address for QuoteRing by opening this link. It works once and expires in 24 hours.\n\n${link}${footer}`,
  }),
  resetPassword: (to: string, link: string): Mail => ({
    to,
    subject: 'Reset your QuoteRing password',
    text: `Open this link to choose a new password. It works once and expires in 1 hour.\n\n${link}${footer}`,
  }),
  invitation: (to: string, link: string, tenantName: string, roleLabel: string): Mail => ({
    to,
    subject: `You have been invited to ${tenantName} on QuoteRing`,
    text: `You have been invited to join ${tenantName} on QuoteRing as ${roleLabel}. Open this link to accept. It expires in 7 days.\n\n${link}${footer}`,
  }),
  twoStepReset: (to: string, link: string): Mail => ({
    to,
    subject: 'Two-step sign-in was turned off for your account',
    text: `QuoteRing support turned off two-step sign-in for your account, because you asked for help after losing your authenticator app. You were signed out everywhere, and now sign in with your password only. Set up the app again here.\n\n${link}\n\nIf you did not ask for this, reset your password now and contact us.\n\nQuoteRing`,
  }),
  alreadyRegistered: (to: string, link: string): Mail => ({
    to,
    subject: 'You already have a QuoteRing account',
    text: `Someone tried to create a QuoteRing account with this email address, but one already exists. Sign in here, or reset your password from the sign-in page.\n\n${link}${footer}`,
  }),
};
