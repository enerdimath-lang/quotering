import { INDUSTRIES } from '@quotering/shared';
import { describe, expect, it } from 'vitest';
import { findTemplate, TEMPLATES, templateSchema } from '../src/setup/templates';

describe('industry templates', () => {
  it('cover plumbing, heating and cooling, roofing and cleaning', () => {
    expect(TEMPLATES.map((template) => template.key).sort()).toEqual([
      'cleaning',
      'hvac',
      'plumbing',
      'roofing',
    ]);
  });

  it.each(TEMPLATES.map((template) => [template.key, template] as const))(
    '%s is valid data',
    (_key, template) => {
      expect(templateSchema.safeParse(template).success).toBe(true);
      expect(INDUSTRIES).toContain(template.industry);
      expect(template.version).toBeGreaterThanOrEqual(1);
      expect(template.services.length).toBeGreaterThanOrEqual(4);
    },
  );

  it.each(TEMPLATES.map((template) => [template.key, template] as const))(
    '%s has unique keys, so applying it twice matches the same rows',
    (_key, template) => {
      const serviceKeys = template.services.map((service) => service.key);
      expect(new Set(serviceKeys).size).toBe(serviceKeys.length);
      for (const service of template.services) {
        const questionKeys = service.questions.map((question) => question.key);
        expect(new Set(questionKeys).size, service.key).toBe(questionKeys.length);
      }
    },
  );

  it('contain no prices: every business sets its own', () => {
    const text = JSON.stringify(TEMPLATES);
    expect(text).not.toMatch(/amountCents|"price"|\$\d/);
  });

  it('give every trade at least one service that can be an emergency', () => {
    for (const template of TEMPLATES.filter((t) => t.key !== 'cleaning')) {
      expect(
        template.services.some((service) => service.emergencyEligible),
        template.key,
      ).toBe(true);
    }
  });

  it('are found by key', () => {
    expect(findTemplate('hvac')?.key).toBe('hvac');
    expect(findTemplate('astrology')).toBeUndefined();
  });
});
