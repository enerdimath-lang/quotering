import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { decodeCursor, encodeCursor, pageQuerySchema } from '../src/index';

describe('pagination', () => {
  it('round-trips a cursor', () => {
    const cursor = encodeCursor({ createdAt: '2026-12-09T10:00:00.000Z', id: 'abc' });
    const schema = z.object({ createdAt: z.string(), id: z.string() });
    expect(decodeCursor(cursor, schema)).toEqual({
      createdAt: '2026-12-09T10:00:00.000Z',
      id: 'abc',
    });
  });

  it('returns null for a tampered or malformed cursor', () => {
    const schema = z.object({ id: z.string() });
    expect(decodeCursor('not-base64-json', schema)).toBeNull();
    expect(decodeCursor(encodeCursor({ other: 1 }), schema)).toBeNull();
  });

  it('applies the default limit and rejects limits above the maximum', () => {
    expect(pageQuerySchema.parse({}).limit).toBe(25);
    expect(pageQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
    expect(pageQuerySchema.parse({ limit: '10' }).limit).toBe(10);
  });
});
