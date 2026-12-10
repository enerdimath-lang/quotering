import type { Channel } from '@quotering/shared';

/** A message to hand to a provider. Channel-neutral: adapters translate it. */
export interface SendRequest {
  channel: Channel;
  /** The business number, E.164. */
  from: string;
  /** The customer's number, E.164. */
  to: string;
  body: string;
}

export interface SendResult {
  providerMessageId: string;
}

export interface ChannelErrorInfo {
  /**
   * `not_sent`: the provider refused, so nothing went out. `unknown`: the request may have been
   * accepted. An unknown outcome is never retried automatically, because that could send twice.
   */
  outcome: 'not_sent' | 'unknown';
  /** For `not_sent`: whether trying again later may work. */
  retryable?: boolean;
  /** The provider's error code, when it gave one. */
  code?: string | null;
}

export class ChannelError extends Error {
  readonly outcome: ChannelErrorInfo['outcome'];
  readonly retryable: boolean;
  readonly code: string | null;

  constructor(message: string, info: ChannelErrorInfo) {
    super(message);
    this.name = 'ChannelError';
    this.outcome = info.outcome;
    this.retryable = info.outcome === 'not_sent' && (info.retryable ?? false);
    this.code = info.code ?? null;
  }
}

/** Sends messages through one provider. */
export interface ChannelSender {
  /** Stored with each message, for example `twilio` or `mock`. */
  readonly provider: string;
  send(request: SendRequest): Promise<SendResult>;
}

/**
 * A sender that reaches nobody. Used in development, in tests, and whenever no provider is
 * configured. It records what it was asked to send, so tests can assert on it.
 */
export class MockSender implements ChannelSender {
  readonly provider: string;
  readonly sent: SendRequest[] = [];
  /** Set to make the next sends fail the given way. */
  failWith: ChannelError | null = null;
  private counter = 0;

  /** `provider` lets a test stand in for a real provider, so its delivery reports match. */
  constructor(provider = 'mock') {
    this.provider = provider;
  }

  send(request: SendRequest): Promise<SendResult> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.sent.push(request);
    this.counter += 1;
    return Promise.resolve({
      providerMessageId: `MOCK${Date.now().toString(36)}${this.counter.toString(36)}${Math.random().toString(36).slice(2, 10)}`,
    });
  }

  to(number: string): SendRequest[] {
    return this.sent.filter((request) => request.to === number);
  }

  clear(): void {
    this.sent.length = 0;
    this.failWith = null;
  }
}
