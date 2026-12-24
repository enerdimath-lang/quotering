import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, tracedFetch } from '../src/index';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return {
    logger: createLogger({ name: 'test', destination }),
    text: () => lines.join(''),
    last: () => JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>,
  };
}

const URL_WITH_SECRETS =
  'https://api.vendor.example/2010/Accounts/AC123secret/Messages.json?token=tok_live_abc';

describe('tracedFetch', () => {
  it('logs who was called, the status and the time, and nothing else about the request', async () => {
    const log = capture();
    const send = tracedFetch(log.logger, 'twilio', async () => new Response('{}', { status: 201 }));

    const response = await send(URL_WITH_SECRETS, {
      method: 'post',
      headers: { authorization: 'Basic c2VjcmV0' },
      body: 'Body=My+boiler+is+leaking',
    });

    expect(response.status).toBe(201);
    expect(log.last()).toMatchObject({
      level: 30,
      event: 'vendor.call',
      vendor: 'twilio',
      method: 'POST',
      host: 'api.vendor.example',
      status: 201,
    });
    expect(typeof log.last().durationMs).toBe('number');
    for (const secret of ['AC123secret', 'tok_live_abc', 'c2VjcmV0', 'boiler', 'Messages.json']) {
      expect(log.text()).not.toContain(secret);
    }
  });

  it('passes the request through unchanged', async () => {
    const log = capture();
    const seen: unknown[] = [];
    const init = { method: 'PUT', body: 'bytes' };
    const send = tracedFetch(log.logger, 's3', async (...args) => {
      seen.push(...args);
      return new Response(null, { status: 200 });
    });

    await send(URL_WITH_SECRETS, init);

    expect(seen).toEqual([URL_WITH_SECRETS, init]);
  });

  it('warns when the vendor answers with a server error, and still returns the answer', async () => {
    const log = capture();
    const send = tracedFetch(log.logger, 'jobber', async () => new Response('', { status: 503 }));

    const response = await send(new URL(URL_WITH_SECRETS));

    expect(response.status).toBe(503);
    expect(log.last()).toMatchObject({ level: 40, event: 'vendor.call', status: 503 });
  });

  it('logs a failure to connect by name and throws the same error', async () => {
    const log = capture();
    const failure = new DOMException(`timed out calling ${URL_WITH_SECRETS}`, 'TimeoutError');
    const send = tracedFetch(log.logger, 'stripe', async () => {
      throw failure;
    });

    await expect(send(URL_WITH_SECRETS)).rejects.toBe(failure);
    expect(log.last()).toMatchObject({
      level: 40,
      event: 'vendor.call_failed',
      vendor: 'stripe',
      host: 'api.vendor.example',
      reason: 'TimeoutError',
    });
    expect(log.text()).not.toContain('AC123secret');
  });
});
