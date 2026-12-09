import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, apiRequest } from '../src/lib/api';

const schema = z.object({ ok: z.boolean() });

function respond(status: number, body: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

describe('apiRequest', () => {
  it('sends same-origin credentials and no CSRF header on reads', async () => {
    const fetchMock = respond(200, { ok: true });
    await expect(apiRequest('/api/v1/thing', { schema })).resolves.toEqual({ ok: true });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.credentials).toBe('same-origin');
    expect((init?.headers as Record<string, string>)['x-quotering-csrf']).toBeUndefined();
  });

  it('adds the CSRF header and JSON body on writes', async () => {
    const fetchMock = respond(200, { ok: true });
    await apiRequest('/api/v1/thing', { method: 'POST', body: { a: 1 }, schema });
    const init = fetchMock.mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>)['x-quotering-csrf']).toBe('1');
    expect(init?.body).toBe('{"a":1}');
  });

  it('refuses absolute URLs so credentials cannot be sent to another host', async () => {
    await expect(apiRequest('https://evil.example/x', { schema })).rejects.toThrow(/relative/);
  });

  it('turns an error response into an ApiError with code, details and request id', async () => {
    respond(400, {
      error: {
        code: 'validation_failed',
        message: 'The request is not valid',
        details: [{ path: 'body/name', message: 'Too short' }],
        requestId: 'req-1',
      },
    });
    const error = await apiRequest('/api/v1/thing', { schema }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: 'validation_failed',
      status: 400,
      requestId: 'req-1',
      details: [{ path: 'body/name', message: 'Too short' }],
    });
  });

  it('reports a network failure with its own code', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(apiRequest('/api/v1/thing', { schema })).rejects.toMatchObject({
      code: 'network_error',
      status: 0,
    });
  });

  it('rejects a success response that does not match the schema', async () => {
    respond(200, { ok: 'yes' });
    await expect(apiRequest('/api/v1/thing', { schema })).rejects.toMatchObject({
      code: 'internal_error',
    });
  });
});
