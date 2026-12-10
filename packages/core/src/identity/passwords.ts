import { hash, verify } from '@node-rs/argon2';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@quotering/shared';

// Argon2id, OWASP-recommended parameters: 19 MiB memory, 2 passes, 1 lane.
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

/** Never throws: a malformed stored hash counts as a failed check. */
export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(storedHash, password);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/**
 * Spends the same time as a real check when the account does not exist, so response time does not
 * reveal which emails are registered.
 */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword('quotering-dummy-password-for-timing');
  await verifyPassword(await dummyHash, password);
}

// Deliberately short: length does most of the work. This catches the passwords that still pass a
// 12-character minimum because people pad a common word.
const COMMON = [
  'password',
  'qwerty',
  '123456',
  '111111',
  'letmein',
  'welcome',
  'admin',
  'iloveyou',
  'abc123',
  'monkey',
  'dragon',
  'football',
  'baseball',
  'sunshine',
  'princess',
  'changeme',
  'quotering',
];

/** Returns a problem description, or null when the password is acceptable. */
export function passwordProblem(password: string, context: { email?: string } = {}): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Use at least ${PASSWORD_MIN_LENGTH} characters`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Use at most ${PASSWORD_MAX_LENGTH} characters`;
  }
  const lower = password.toLowerCase();
  if (new Set(lower).size < 5) {
    return 'Use a wider mix of characters';
  }
  if (/^\d+$/.test(password)) {
    return 'Use letters as well as digits';
  }
  // "Password!2026" is still "password": compare the letters alone against the common list.
  const lettersOnly = lower.replace(/[^a-z]/g, '');
  if (COMMON.includes(lettersOnly)) {
    return 'This password is too common. Choose something harder to guess.';
  }
  const local = context.email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) {
    return 'Do not use your email address in your password';
  }
  return null;
}
