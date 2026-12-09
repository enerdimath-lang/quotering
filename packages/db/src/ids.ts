import { v7 as uuidv7, validate } from 'uuid';

/** Time-ordered UUID (v7). Keeps primary-key indexes compact and inserts append-mostly. */
export function newId(): string {
  return uuidv7();
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && validate(value);
}
