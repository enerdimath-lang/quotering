import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, matchTotp, stepAt, totpCode } from '../src/index';

// The SHA-1 test key of RFC 6238, appendix B: the ASCII bytes "12345678901234567890".
const RFC_KEY = Buffer.from('12345678901234567890', 'ascii');

describe('TOTP', () => {
  it('reproduces the RFC 6238 test vectors (last six digits)', () => {
    const vectors: Array<[number, string]> = [
      [59, '287082'],
      [1111111109, '081804'],
      [1111111111, '050471'],
      [1234567890, '005924'],
      [2000000000, '279037'],
      [20000000000, '353130'],
    ];
    for (const [seconds, code] of vectors) {
      expect(totpCode(RFC_KEY, stepAt(new Date(seconds * 1000))), String(seconds)).toBe(code);
    }
  });

  it('accepts the step before and after, and never a step already used', () => {
    const now = new Date(1_800_000_000_000);
    const step = stepAt(now);
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, step), now, null)).toBe(step);
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, step - 1), now, null)).toBe(step - 1);
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, step + 1), now, null)).toBe(step + 1);
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, step - 2), now, null)).toBeNull();
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, step), now, step)).toBeNull();
    expect(matchTotp(RFC_KEY, '000000', now, null)).toBe(
      totpCode(RFC_KEY, step - 1) === '000000' ||
        totpCode(RFC_KEY, step) === '000000' ||
        totpCode(RFC_KEY, step + 1) === '000000'
        ? expect.any(Number)
        : null,
    );
  });
});

describe('base32', () => {
  it('round-trips, ignores spaces and case, and matches the RFC 4648 examples', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('mzxw 6ytb oi').toString()).toBe('foobar');
    const bytes = Buffer.from([0, 1, 2, 250, 255, 128, 7]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(() => base32Decode('not base32!')).toThrow();
  });
});
