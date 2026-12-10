/**
 * Money on screen. Amounts travel as whole cents; text is converted with string arithmetic so a
 * typed "19.99" can never become 1998.9999 on the way.
 */

/** `"149"`, `"149.5"` or `"149.50"` to 14950. Null when the text is not a plain amount. */
export function parseAmount(text: string): number | null {
  const cleaned = text.trim().replace(/,/g, '');
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? '').padEnd(2, '0'));
  return whole * 100 + fraction;
}

/** 14950 to `"149.50"`, for putting an amount back into a text field. */
export function amountToText(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export function formatMoney(cents: number, currency: string | null): string {
  if (!currency) return amountToText(cents);
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
}
