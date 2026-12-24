import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, redact, redactString, REDACTED, withoutBoundValues } from '../src/index';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return {
    lines,
    destination,
    last: () => JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>,
  };
}

describe('redact', () => {
  it('replaces values of sensitive keys at any depth', () => {
    const result = redact({
      user: { email: 'jo@example.com', password: 'hunter2', name: 'Jo' },
      headers: { authorization: 'Bearer abc', 'x-api-key': 'k', cookie: 'sid=1' },
      message: { body: 'My boiler is leaking', from: '+14155550123', to: '+14155550199' },
      photoUrl: 'https://files.example.com/p.jpg?sig=1',
      sessionToken: 'tok',
    }) as Record<string, Record<string, unknown>>;

    expect(result.user).toEqual({ email: REDACTED, password: REDACTED, name: 'Jo' });
    expect(result.headers).toEqual({
      authorization: REDACTED,
      'x-api-key': REDACTED,
      cookie: REDACTED,
    });
    expect(result.message).toEqual({ body: REDACTED, from: REDACTED, to: REDACTED });
    expect(result.photoUrl).toBe(REDACTED);
    expect(result.sessionToken).toBe(REDACTED);
  });

  it('masks emails and phone numbers inside free text', () => {
    expect(redactString('Call +1 (415) 555-0123 or mail jo.smith@example.co.uk today')).toBe(
      'Call [phone] or mail [email] today',
    );
    expect(redactString('UK 020 7946 0958 and AU 0412345678')).toBe('UK [phone] and AU [phone]');
  });

  it('leaves identifiers, timestamps and small numbers alone', () => {
    const id = '01934567-1234-7abc-8def-0123456789ab';
    expect(redactString(`lead ${id} at 2026-12-09T10:15:00.000Z took 1234 ms`)).toBe(
      `lead ${id} at 2026-12-09T10:15:00.000Z took 1234 ms`,
    );
    expect(redact({ durationMs: 14155550123, leadId: id })).toEqual({
      durationMs: 14155550123,
      leadId: id,
    });
  });

  it('handles arrays, nulls and deep nesting without throwing', () => {
    expect(redact([{ phone: '+14155550123' }, null, 'a@b.io'])).toEqual([
      { phone: REDACTED },
      null,
      '[email]',
    ]);
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    expect(() => redact(deep)).not.toThrow();
  });
});

describe('createLogger', () => {
  it('redacts structured fields and the message', () => {
    const { destination, last } = capture();
    const logger = createLogger({ name: 'test', destination });
    logger.info(
      { phone: '+14155550123', token: 'secret-token', note: 'reach me at jo@example.com' },
      'Sent to +14155550123',
    );
    const line = last();
    expect(line.phone).toBe(REDACTED);
    expect(line.token).toBe(REDACTED);
    expect(line.note).toBe('reach me at [email]');
    expect(line.msg).toBe('Sent to [phone]');
    expect(JSON.stringify(line)).not.toContain('4155550123');
    expect(JSON.stringify(line)).not.toContain('secret-token');
  });

  it('redacts personal data inside error messages', () => {
    const { destination, last } = capture();
    const logger = createLogger({ name: 'test', destination });
    logger.error({ err: new Error('Delivery to +14155550123 failed') }, 'Send failed');
    const line = last() as { err: { message: string; stack: string } };
    expect(line.err.message).toBe('Delivery to [phone] failed');
    expect(line.err.stack).not.toContain('4155550123');
  });

  it('keeps a failed statement and drops the values that were bound to it', () => {
    const { destination, last, lines } = capture();
    const logger = createLogger({ name: 'test', destination });
    // Shaped as the database layer reports a failed statement.
    const statement = 'insert into "users" ("name", "password_hash") values ($1, $2)';
    const values = [
      'Dana Whitfield',
      '$argon2id$v=19$m=19456$c2FsdA$aGFzaA',
      'Water is coming\nthrough the ceiling',
    ];
    const cause = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const failure = Object.assign(
      new Error(`Failed query: ${statement}\nparams: ${values.join(',')}`, { cause }),
      {
        query: statement,
        params: values,
      },
    );

    logger.error({ err: failure }, 'Unhandled error');

    const logged = last().err as { message: string; stack: string };
    // The logger adds the cause's own message after it.
    expect(logged.message.startsWith(`Failed query: ${statement}`)).toBe(true);
    expect(logged.message).not.toContain('params');
    expect(logged.stack).toContain('    at ');
    // The database's own reason survives: it is what tells a deadlock from a broken connection.
    expect(lines.join('')).toContain('deadlock detected');
    for (const value of ['Dana', 'argon2id', 'ceiling']) {
      expect(lines.join('')).not.toContain(value);
    }

    // What the job queue stores for a failed job is cleaned the same way.
    const stored = withoutBoundValues(failure) as Error;
    expect(stored.message).toBe(`Failed query: ${statement}`);
    expect(stored.cause).toBe(cause);
    const ordinary = new Error('Something else');
    expect(withoutBoundValues(ordinary)).toBe(ordinary);
  });

  it('logs only the path of a request, never its query string', () => {
    const { destination, last } = capture();
    const logger = createLogger({ name: 'test', destination });
    logger.info({ req: { id: 'r1', method: 'GET', url: '/reset?token=abc123' } }, 'request');
    expect(last().req).toEqual({ id: 'r1', method: 'GET', path: '/reset' });
  });

  it('summarises framework request and response objects instead of walking them', () => {
    const { destination, last } = capture();
    const logger = createLogger({ name: 'test', destination });
    // Shaped like a framework reply: the status is a getter and the object holds a socket.
    class Reply {
      raw = { socket: { remoteAddress: '10.0.0.1', secret: 's' } };
      get statusCode() {
        return 204;
      }
    }
    const request = {
      id: 'r2',
      method: 'POST',
      url: '/x?a=1',
      headers: { cookie: 'sid=1' },
      raw: {},
    };
    logger.info({ req: request, res: new Reply() }, 'done');
    expect(last().req).toEqual({ id: 'r2', method: 'POST', path: '/x' });
    expect(last().res).toEqual({ statusCode: 204 });
  });
});
