import { describe, expect, it } from 'vitest';
import { isUuid, newId } from '../src/index';

describe('ids', () => {
  it('generates valid, unique, time-ordered ids', async () => {
    const first = newId();
    await new Promise((resolve) => setTimeout(resolve, 3));
    const second = newId();
    expect(isUuid(first)).toBe(true);
    expect(first[14]).toBe('7');
    expect(first).not.toBe(second);
    expect(first < second).toBe(true);
  });

  it('recognises invalid ids', () => {
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(undefined)).toBe(false);
    expect(isUuid(42)).toBe(false);
  });
});
