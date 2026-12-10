import { useTenant } from './session';

/** The API base path and query-key prefix for the business in the address bar. */
export function useTenantApi() {
  const { me, membership } = useTenant();
  return {
    me,
    membership,
    base: `/api/v1/t/${membership.tenantId}`,
    key: (...parts: string[]) => ['tenant', membership.tenantId, ...parts],
  };
}

/** Text from a form field, or null when it was left empty. */
export const blankToNull = (value: string | undefined): string | null => {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
};

/** Splits a list typed with commas or one item per line. */
export const splitList = (value: string): string[] =>
  value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '');
