import { ANSWER_TYPES, INDUSTRIES } from '@quotering/shared';
import { z } from 'zod';

/**
 * Industry templates: a starting service list and intake questions for a trade.
 *
 * Templates are data, checked against `templateSchema` when the module loads and again in tests.
 * They contain no prices: every business sets its own.
 *
 * Changing a template: raise its `version`. Keys of services and questions are permanent, because
 * a business that applied an earlier version is matched to the new one by key. Applying a newer
 * version adds what is missing and never overwrites what the business has edited.
 */

const keySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

const templateQuestionSchema = z
  .object({
    key: keySchema,
    prompt: z.string().min(3).max(300),
    answerType: z.enum(ANSWER_TYPES),
    options: z.array(z.string().min(1).max(80)).max(12).default([]),
    required: z.boolean().default(false),
  })
  .refine(
    (q) =>
      q.answerType === 'single_choice' || q.answerType === 'multi_choice'
        ? q.options.length >= 2
        : q.options.length === 0,
    { message: 'Options are required for choice questions and not allowed otherwise' },
  );

const templateServiceSchema = z.object({
  key: keySchema,
  name: z.string().min(2).max(80),
  description: z.string().max(500),
  category: z.string().max(60),
  durationMinutes: z.number().int().min(15).max(1440).nullable(),
  emergencyEligible: z.boolean().default(false),
  questions: z.array(templateQuestionSchema).max(20),
});

const unique = (keys: string[]) => new Set(keys).size === keys.length;

export const templateSchema = z
  .object({
    key: keySchema,
    version: z.number().int().min(1),
    name: z.string().min(2).max(60),
    industry: z.enum(INDUSTRIES),
    description: z.string().max(300),
    services: z.array(templateServiceSchema).min(1).max(40),
  })
  .refine((t) => unique(t.services.map((s) => s.key)), { message: 'Service keys must be unique' })
  .refine((t) => t.services.every((s) => unique(s.questions.map((q) => q.key))), {
    message: 'Question keys must be unique within a service',
  });

export type IndustryTemplate = z.infer<typeof templateSchema>;
type TemplateInput = z.input<typeof templateSchema>;
type QuestionInput = TemplateInput['services'][number]['questions'][number];

const yesNo = (key: string, prompt: string, required = false): QuestionInput => ({
  key,
  prompt,
  answerType: 'yes_no',
  required,
});
const choose = (
  key: string,
  prompt: string,
  options: string[],
  required = false,
): QuestionInput => ({ key, prompt, answerType: 'single_choice', options, required });
const text = (key: string, prompt: string, required = false): QuestionInput => ({
  key,
  prompt,
  answerType: 'text',
  required,
});
const photo = (key: string, prompt: string): QuestionInput => ({
  key,
  prompt,
  answerType: 'photo',
});

const PROPERTY_TYPE = choose('property-type', 'What type of property is it?', [
  'House',
  'Apartment or condo',
  'Commercial',
  'Other',
]);
const OWNER = choose('owner-or-tenant', 'Do you own the property or rent it?', [
  'Own',
  'Rent',
  'Property manager',
]);

const plumbing: TemplateInput = {
  key: 'plumbing',
  version: 1,
  name: 'Plumbing',
  industry: 'plumbing',
  description: 'Leaks, drains, water heaters, toilets and fixtures, with emergency call-outs.',
  services: [
    {
      key: 'leak-repair',
      name: 'Leak repair',
      description: 'Find and repair a leaking pipe, fitting or fixture.',
      category: 'Repairs',
      durationMinutes: 90,
      emergencyEligible: true,
      questions: [
        yesNo('active-leak', 'Is water leaking right now?', true),
        yesNo('water-shut-off', 'Have you been able to shut off the water?'),
        choose('leak-location', 'Where is the leak?', [
          'Kitchen',
          'Bathroom',
          'Basement',
          'Ceiling or wall',
          'Outside',
          'Not sure',
        ]),
        photo('leak-photo', 'Can you send a photo of the leak?'),
      ],
    },
    {
      key: 'drain-cleaning',
      name: 'Drain cleaning',
      description: 'Clear a slow or blocked sink, shower, toilet or main line.',
      category: 'Drains',
      durationMinutes: 60,
      emergencyEligible: true,
      questions: [
        choose(
          'drain-fixture',
          'Which drain is blocked?',
          ['Kitchen sink', 'Bathroom sink', 'Shower or tub', 'Toilet', 'Floor drain', 'Several'],
          true,
        ),
        yesNo('sewage-backup', 'Is water or sewage backing up into the home?', true),
        yesNo('tried-before', 'Has this drain been blocked before?'),
      ],
    },
    {
      key: 'water-heater',
      name: 'Water heater repair or replacement',
      description: 'Repair or replace a tank or tankless water heater.',
      category: 'Water heaters',
      durationMinutes: 180,
      emergencyEligible: true,
      questions: [
        choose(
          'heater-problem',
          'What is happening?',
          ['No hot water', 'Not enough hot water', 'Leaking', 'Strange noise', 'Want a new one'],
          true,
        ),
        choose('heater-fuel', 'Is it gas or electric?', ['Gas', 'Electric', 'Not sure']),
        choose('heater-age', 'About how old is it?', [
          'Under 5 years',
          '5 to 10 years',
          'Over 10 years',
          'Not sure',
        ]),
        photo('heater-label', 'Can you send a photo of the label on the unit?'),
      ],
    },
    {
      key: 'toilet-repair',
      name: 'Toilet repair',
      description: 'Fix a running, leaking, blocked or loose toilet.',
      category: 'Repairs',
      durationMinutes: 60,
      questions: [
        choose(
          'toilet-problem',
          'What is the toilet doing?',
          ['Running constantly', 'Blocked', 'Leaking at the base', 'Will not flush', 'Loose'],
          true,
        ),
        yesNo('only-toilet', 'Is this the only toilet in the home?'),
      ],
    },
    {
      key: 'fixture-install',
      name: 'Faucet and fixture installation',
      description: 'Install or replace a faucet, sink, shower valve or garbage disposal.',
      category: 'Installations',
      durationMinutes: 90,
      questions: [
        choose(
          'fixture-type',
          'What needs installing?',
          ['Faucet', 'Sink', 'Shower or tub valve', 'Garbage disposal', 'Other'],
          true,
        ),
        yesNo('have-fixture', 'Do you already have the new fixture?'),
      ],
    },
    {
      key: 'burst-pipe',
      name: 'Burst pipe',
      description: 'Urgent repair of a burst or frozen pipe.',
      category: 'Emergency',
      durationMinutes: 120,
      emergencyEligible: true,
      questions: [
        yesNo('water-shut-off', 'Is the main water supply shut off?', true),
        yesNo('near-electrics', 'Is water near electrical outlets or the panel?', true),
        photo('damage-photo', 'Can you send a photo of the damage?'),
      ],
    },
  ],
};

const hvac: TemplateInput = {
  key: 'hvac',
  version: 1,
  name: 'Heating and cooling',
  industry: 'hvac',
  description: 'Repair, maintenance and replacement of furnaces, air conditioners and heat pumps.',
  services: [
    {
      key: 'ac-repair',
      name: 'Air conditioning repair',
      description: 'Diagnose and repair an air conditioner that is not cooling properly.',
      category: 'Cooling',
      durationMinutes: 90,
      emergencyEligible: true,
      questions: [
        choose(
          'ac-problem',
          'What is the air conditioner doing?',
          [
            'Not turning on',
            'Running but not cooling',
            'Leaking water',
            'Strange noise',
            'Bad smell',
          ],
          true,
        ),
        choose('system-type', 'What kind of system is it?', [
          'Central air',
          'Heat pump',
          'Ductless mini-split',
          'Not sure',
        ]),
        yesNo('vulnerable-occupants', 'Is anyone in the home elderly, an infant or unwell?'),
      ],
    },
    {
      key: 'heating-repair',
      name: 'Heating repair',
      description: 'Diagnose and repair a furnace, boiler or heat pump that is not heating.',
      category: 'Heating',
      durationMinutes: 90,
      emergencyEligible: true,
      questions: [
        choose(
          'heat-problem',
          'What is the heating doing?',
          [
            'No heat at all',
            'Not enough heat',
            'Turns on and off',
            'Strange noise',
            'Strange smell',
          ],
          true,
        ),
        choose('heat-fuel', 'What does it run on?', ['Gas', 'Electric', 'Oil', 'Not sure']),
        yesNo('gas-smell', 'Do you smell gas?', true),
      ],
    },
    {
      key: 'maintenance-visit',
      name: 'Seasonal maintenance',
      description: 'Inspect, clean and tune a heating or cooling system.',
      category: 'Maintenance',
      durationMinutes: 60,
      questions: [
        choose(
          'maintenance-system',
          'Which system should we service?',
          ['Cooling', 'Heating', 'Both'],
          true,
        ),
        yesNo('last-service', 'Has it been serviced in the last 12 months?'),
      ],
    },
    {
      key: 'system-replacement',
      name: 'System replacement estimate',
      description: 'Visit to assess and quote a new heating or cooling system.',
      category: 'Installations',
      durationMinutes: 90,
      questions: [
        choose('replace-what', 'What would you like to replace?', [
          'Air conditioner',
          'Furnace',
          'Heat pump',
          'Whole system',
        ]),
        choose('system-age', 'About how old is the current system?', [
          'Under 10 years',
          '10 to 15 years',
          'Over 15 years',
          'Not sure',
        ]),
        text('home-size', 'Roughly how large is the home?'),
        photo('unit-label', 'Can you send a photo of the label on the current unit?'),
      ],
    },
    {
      key: 'thermostat',
      name: 'Thermostat installation',
      description: 'Install or replace a thermostat, including smart thermostats.',
      category: 'Installations',
      durationMinutes: 60,
      questions: [yesNo('have-thermostat', 'Do you already have the new thermostat?')],
    },
    {
      key: 'duct-cleaning',
      name: 'Duct cleaning',
      description: 'Clean supply and return ducts and vents.',
      category: 'Air quality',
      durationMinutes: 180,
      questions: [text('vent-count', 'About how many vents are in the home?')],
    },
  ],
};

const roofing: TemplateInput = {
  key: 'roofing',
  version: 1,
  name: 'Roofing',
  industry: 'roofing',
  description: 'Leak repairs, inspections, storm damage and roof replacement estimates.',
  services: [
    {
      key: 'roof-leak',
      name: 'Roof leak repair',
      description: 'Find and repair a roof leak.',
      category: 'Repairs',
      durationMinutes: 120,
      emergencyEligible: true,
      questions: [
        yesNo('active-leak', 'Is water coming into the building right now?', true),
        choose('leak-where', 'Where do you see the leak inside?', [
          'Ceiling',
          'Wall',
          'Attic',
          'Around a chimney or skylight',
          'Not sure',
        ]),
        photo('leak-photo', 'Can you send a photo of the damage?'),
      ],
    },
    {
      key: 'roof-inspection',
      name: 'Roof inspection',
      description: 'Inspect the roof and report its condition.',
      category: 'Inspections',
      durationMinutes: 60,
      questions: [
        choose('inspection-reason', 'Why do you need an inspection?', [
          'Buying or selling',
          'After a storm',
          'Insurance',
          'Routine check',
        ]),
        choose(
          'storeys',
          'How many storeys is the building?',
          ['One', 'Two', 'Three or more'],
          true,
        ),
      ],
    },
    {
      key: 'storm-damage',
      name: 'Storm damage repair',
      description: 'Assess and repair damage from wind, hail or fallen trees.',
      category: 'Repairs',
      durationMinutes: 120,
      emergencyEligible: true,
      questions: [
        choose(
          'storm-type',
          'What caused the damage?',
          ['Wind', 'Hail', 'Fallen tree', 'Not sure'],
          true,
        ),
        yesNo('roof-open', 'Is part of the roof open to the weather?', true),
        yesNo('insurance-claim', 'Are you making an insurance claim?'),
        photo('storm-photo', 'Can you send photos of the damage?'),
      ],
    },
    {
      key: 'roof-replacement',
      name: 'Roof replacement estimate',
      description: 'Visit to measure and quote a new roof.',
      category: 'Replacement',
      durationMinutes: 90,
      questions: [
        choose('roof-material', 'What is the roof made of now?', [
          'Asphalt shingles',
          'Metal',
          'Tile',
          'Flat or membrane',
          'Not sure',
        ]),
        choose('roof-age', 'About how old is the roof?', [
          'Under 10 years',
          '10 to 20 years',
          'Over 20 years',
          'Not sure',
        ]),
        choose(
          'storeys',
          'How many storeys is the building?',
          ['One', 'Two', 'Three or more'],
          true,
        ),
      ],
    },
    {
      key: 'gutters',
      name: 'Gutter repair and cleaning',
      description: 'Clean, repair or replace gutters and downspouts.',
      category: 'Gutters',
      durationMinutes: 90,
      questions: [
        choose(
          'gutter-need',
          'What do the gutters need?',
          ['Cleaning', 'Repair', 'Replacement'],
          true,
        ),
      ],
    },
  ],
};

const cleaning: TemplateInput = {
  key: 'cleaning',
  version: 1,
  name: 'Cleaning',
  industry: 'cleaning',
  description: 'Regular, deep and move-out cleaning for homes and small offices.',
  services: [
    {
      key: 'standard-clean',
      name: 'Standard home cleaning',
      description: 'Routine cleaning of kitchens, bathrooms, bedrooms and living areas.',
      category: 'Home',
      durationMinutes: 120,
      questions: [
        choose('bedrooms', 'How many bedrooms?', ['1', '2', '3', '4', '5 or more'], true),
        choose('bathrooms', 'How many bathrooms?', ['1', '2', '3', '4 or more'], true),
        choose('frequency', 'How often would you like cleaning?', [
          'One time',
          'Weekly',
          'Every two weeks',
          'Monthly',
        ]),
        yesNo('pets', 'Are there pets in the home?'),
      ],
    },
    {
      key: 'deep-clean',
      name: 'Deep cleaning',
      description: 'Thorough top-to-bottom clean, including inside appliances on request.',
      category: 'Home',
      durationMinutes: 240,
      questions: [
        choose('bedrooms', 'How many bedrooms?', ['1', '2', '3', '4', '5 or more'], true),
        choose('bathrooms', 'How many bathrooms?', ['1', '2', '3', '4 or more'], true),
        {
          key: 'extras',
          prompt: 'Would you like any extras?',
          answerType: 'multi_choice',
          options: ['Inside oven', 'Inside fridge', 'Inside windows', 'Inside cabinets'],
        },
      ],
    },
    {
      key: 'move-out-clean',
      name: 'Move-in or move-out cleaning',
      description: 'Cleaning of an empty home before or after a move.',
      category: 'Home',
      durationMinutes: 300,
      questions: [
        choose('bedrooms', 'How many bedrooms?', ['1', '2', '3', '4', '5 or more'], true),
        yesNo('empty', 'Will the home be empty of furniture?', true),
        yesNo('utilities-on', 'Will water and electricity be on?', true),
      ],
    },
    {
      key: 'office-clean',
      name: 'Office cleaning',
      description: 'Scheduled cleaning for offices and small commercial spaces.',
      category: 'Commercial',
      durationMinutes: 120,
      questions: [
        text('office-size', 'Roughly how large is the space?', true),
        choose('office-frequency', 'How often would you like cleaning?', [
          'Daily',
          'Several times a week',
          'Weekly',
          'One time',
        ]),
        yesNo('after-hours', 'Does cleaning need to happen outside business hours?'),
      ],
    },
    {
      key: 'post-construction',
      name: 'Post-construction cleaning',
      description: 'Remove dust and debris after building or renovation work.',
      category: 'Specialty',
      durationMinutes: 360,
      questions: [
        text('work-done', 'What work was done?', true),
        photo('site-photo', 'Can you send a photo of the space?'),
      ],
    },
  ],
};

// Common questions are appended to every service of a trade where property details matter.
function withCommon(template: TemplateInput, common: QuestionInput[]): TemplateInput {
  return {
    ...template,
    services: template.services.map((service) => ({
      ...service,
      questions: [...service.questions, ...common],
    })),
  };
}

/** Every template, validated at load. A malformed template stops the process from starting. */
export const TEMPLATES: readonly IndustryTemplate[] = [
  withCommon(plumbing, [PROPERTY_TYPE, OWNER]),
  withCommon(hvac, [PROPERTY_TYPE, OWNER]),
  withCommon(roofing, [PROPERTY_TYPE, OWNER]),
  withCommon(cleaning, []),
].map((template) => templateSchema.parse(template));

export function findTemplate(key: string): IndustryTemplate | undefined {
  return TEMPLATES.find((template) => template.key === key);
}
