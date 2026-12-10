/**
 * Postal codes. Formats are checked per country so a typing mistake is caught when a business
 * sets up its service area, not when a customer is wrongly told "we do not cover you".
 */

interface PostalRule {
  /** Matches a normalised full code. */
  full: RegExp;
  /** Matches a normalised leading part that can stand for a district. */
  prefix: RegExp;
  normalise: (value: string) => string;
  example: string;
}

const squeeze = (value: string) => value.trim().toUpperCase().replace(/\s+/g, ' ');
const compact = (value: string) =>
  value
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');

const RULES: Record<string, PostalRule> = {
  US: {
    full: /^\d{5}$/,
    prefix: /^\d{3,4}$/,
    // ZIP+4 identifies a delivery route, not a wider area; the first five digits are what matter.
    normalise: (value) => compact(value).replace(/^(\d{5})\d{4}$/, '$1'),
    example: '94107',
  },
  CA: {
    full: /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] \d[ABCEGHJ-NPRSTV-Z]\d$/,
    prefix: /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]$/,
    normalise: (value) => {
      const code = compact(value);
      return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
    },
    example: 'M5V 2T6',
  },
  GB: {
    full: /^(GIR 0AA|[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2})$/,
    prefix: /^[A-Z]{1,2}\d[A-Z\d]?$/,
    normalise: (value) => {
      const code = compact(value);
      return code.length >= 5 ? `${code.slice(0, -3)} ${code.slice(-3)}` : code;
    },
    example: 'SW1A 1AA',
  },
  AU: { full: /^\d{4}$/, prefix: /^\d{2,3}$/, normalise: compact, example: '2000' },
  IN: { full: /^[1-9]\d{5}$/, prefix: /^[1-9]\d{2}$/, normalise: compact, example: '560001' },
};

/** Countries without a specific rule accept common shapes and are stored as typed, upper-cased. */
const GENERIC: PostalRule = {
  full: /^[A-Z0-9][A-Z0-9 -]{1,9}$/,
  prefix: /^[A-Z0-9]{2,6}$/,
  normalise: squeeze,
  example: '',
};

const ruleFor = (country: string): PostalRule => RULES[country.toUpperCase()] ?? GENERIC;

export const postalExample = (country: string): string => ruleFor(country).example;

/** The stored form of a full postal code, or null when it is not valid for the country. */
export function normalisePostalCode(country: string, value: string): string | null {
  const rule = ruleFor(country);
  const code = rule.normalise(value);
  return rule.full.test(code) ? code : null;
}

/** The stored form of a postal district (the leading part of a code), or null when not valid. */
export function normalisePostalPrefix(country: string, value: string): string | null {
  const rule = ruleFor(country);
  const prefix = compact(value);
  return rule.prefix.test(prefix) ? prefix : null;
}

export const SERVICE_AREA_KINDS = ['postal_code', 'postal_prefix', 'city'] as const;
export type ServiceAreaKind = (typeof SERVICE_AREA_KINDS)[number];

export interface ServiceAreaRule {
  kind: ServiceAreaKind;
  /** Normalised: postal codes as stored, city names lower-cased. */
  value: string;
}

export const normaliseCity = (value: string): string =>
  value.trim().toLowerCase().replace(/\s+/g, ' ');

export type AreaMatch =
  | { covered: true; matchedBy: ServiceAreaRule }
  | { covered: false; reason: 'outside' | 'not_configured' | 'unrecognised' };

/**
 * Whether an address is inside the service area. This lookup, not the AI, decides coverage.
 * A postal code that is not valid for the country is `unrecognised`, never silently "outside".
 */
export function matchServiceArea(
  country: string,
  rules: readonly ServiceAreaRule[],
  place: { postalCode?: string | undefined; city?: string | undefined },
): AreaMatch {
  if (rules.length === 0) return { covered: false, reason: 'not_configured' };
  const code = place.postalCode ? normalisePostalCode(country, place.postalCode) : null;
  const city = place.city ? normaliseCity(place.city) : null;
  if (place.postalCode && !code && !city) return { covered: false, reason: 'unrecognised' };

  const compactCode = code?.replace(/\s+/g, '') ?? null;
  for (const rule of rules) {
    if (rule.kind === 'postal_code' && code && rule.value === code) {
      return { covered: true, matchedBy: rule };
    }
    if (rule.kind === 'postal_prefix' && code && compactCode) {
      // UK districts are whole outward codes: SW1 must not also match SW11.
      const matches =
        country.toUpperCase() === 'GB'
          ? code.split(' ')[0] === rule.value
          : compactCode.startsWith(rule.value);
      if (matches) return { covered: true, matchedBy: rule };
    }
    if (rule.kind === 'city' && city && rule.value === city) {
      return { covered: true, matchedBy: rule };
    }
  }
  return { covered: false, reason: 'outside' };
}
