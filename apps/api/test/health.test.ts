import { AppError } from '@quotering/core';
import { createPool } from '@quotering/db';
import { apiErrorSchema } from '@quotering/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from './helpers';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({
    configure: (app) => {
      app.post(
        '/test/echo',
        { schema: { body: z.object({ name: z.string().min(2), age: z.number().int() }) } },
        async (request) => request.body,
      );
      app.get('/test/crash', async () => {
        throw new Error('database password is hunter2');
      });
      app.get('/test/refused', async () => {
        throw new AppError('rule_violation', 'Outside the service area');
      });
    },
  });
});

afterAll(async () => {
  await t.close();
});

describe('health endpoints', () => {
  it('GET /healthz answers ok', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('GET /readyz is ready when the database and queue are reachable', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'ready',
      checks: [
        { name: 'database', ok: true },
        { name: 'job_queue', ok: true },
      ],
    });
  });

  it('GET /readyz answers 503 when the database is unreachable, while /healthz stays up', async () => {
    const dead = createPool('postgres://nobody:nothing@127.0.0.1:1/none', { max: 1 });
    const broken = await createTestApp({ pool: dead });
    try {
      const ready = await broken.app.inject({ method: 'GET', url: '/readyz' });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toMatchObject({
        status: 'not_ready',
        checks: [
          { name: 'database', ok: false },
          { name: 'job_queue', ok: false },
        ],
      });
      const live = await broken.app.inject({ method: 'GET', url: '/healthz' });
      expect(live.statusCode).toBe(200);
    } finally {
      await broken.close();
    }
  });

  it('GET /api/v1/meta reports the service', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/api/v1/meta' });
    expect(response.json()).toEqual({
      name: 'quotering-api',
      version: '0.1.0',
      environment: 'test',
    });
  });
});

describe('error model', () => {
  it('answers unknown routes with the standard shape and a request id', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
    const body = apiErrorSchema.parse(response.json());
    expect(body.error.code).toBe('not_found');
    expect(body.error.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('lists each invalid field for a validation failure', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/test/echo',
      payload: { name: 'x', age: 'old' },
    });
    expect(response.statusCode).toBe(400);
    const body = apiErrorSchema.parse(response.json());
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.details?.map((d) => d.path).sort()).toEqual(['body/age', 'body/name']);
  });

  it('answers malformed JSON as a client error', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/test/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"name": ',
    });
    expect(response.statusCode).toBe(400);
    expect(apiErrorSchema.parse(response.json()).error.code).toBe('bad_request');
  });

  it('never leaks the message of an unexpected error', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/test/crash' });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('hunter2');
    expect(apiErrorSchema.parse(response.json()).error).toMatchObject({
      code: 'internal_error',
      message: 'Something went wrong',
    });
  });

  it('passes through the code and message of an application error', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/test/refused' });
    expect(response.statusCode).toBe(422);
    expect(apiErrorSchema.parse(response.json()).error).toMatchObject({
      code: 'rule_violation',
      message: 'Outside the service area',
    });
  });

  it('rejects bodies over the size limit', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/test/echo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'a'.repeat(1024 * 1024 + 10), age: 1 }),
    });
    expect(response.statusCode).toBe(413);
    expect(apiErrorSchema.parse(response.json()).error.code).toBe('payload_too_large');
  });
});

describe('transport security', () => {
  it('sets security headers', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/api/v1/meta' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('allows the web origin with credentials and ignores other origins', async () => {
    const allowed = await t.app.inject({
      method: 'GET',
      url: '/api/v1/meta',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const other = await t.app.inject({
      method: 'GET',
      url: '/api/v1/meta',
      headers: { origin: 'https://evil.example' },
    });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('limits request rate with the standard error shape, but never the probes', async () => {
    const limited = await createTestApp({ env: { RATE_LIMIT_PER_MINUTE: '2' } });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push(
          (await limited.app.inject({ method: 'GET', url: '/api/v1/meta' })).statusCode,
        );
      }
      expect(statuses).toEqual([200, 200, 429, 429]);
      const blocked = await limited.app.inject({ method: 'GET', url: '/api/v1/meta' });
      expect(apiErrorSchema.parse(blocked.json()).error.code).toBe('rate_limited');
      const probe = await limited.app.inject({ method: 'GET', url: '/healthz' });
      expect(probe.statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });
});
