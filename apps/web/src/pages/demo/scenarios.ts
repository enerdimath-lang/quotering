import type { imageAnalysisSchema, QuoteLineInput } from '@quotering/shared';
import type { z } from 'zod';

/**
 * The sandbox's sample data. Everything here is invented: the businesses, the callers, the
 * numbers (555-01xx is reserved for fiction) and the prices. Nothing is read from or written to
 * a real account.
 *
 * The photo readings have the exact shape a real reading must have (`imageAnalysisSchema`): what
 * can be seen and how sure, never a diagnosis, a cause or a price. A test holds them to it.
 */
export type DemoReading = z.infer<typeof imageAnalysisSchema>;

export type DemoScenarioId = 'roof' | 'hvac' | 'pipe';

export interface DemoPricebookItem extends QuoteLineInput {
  /** True for the lines the office put on this quote. The rest stay in the pricebook. */
  onQuote: boolean;
}

export interface DemoScenario {
  id: DemoScenarioId;
  title: string;
  trade: string;
  business: string;
  businessNumber: string;
  customer: string;
  customerNumber: string;
  /** When the call came in, as the contractor would tell it. */
  moment: string;
  /** What the customer texts back after the missed-call reply. */
  customerMessage: string;
  photoCaption: string;
  reading: DemoReading;
  pricebook: DemoPricebookItem[];
  /** Sales tax in hundredths of a percent. An example rate, not advice. */
  taxRateBps: number;
  currency: string;
}

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: 'roof',
    title: 'Storm-damaged roof leak',
    trade: 'Roofing',
    business: 'Northside Roofing',
    businessNumber: '(555) 010-0100',
    customer: 'Dana Whitfield',
    customerNumber: '(555) 010-0142',
    moment: 'Tuesday 6:40pm, crew still on another roof',
    customerMessage:
      'Hi, last night’s storm took some shingles off and water is coming through the ceiling in the back bedroom. Can someone look at it this week?',
    photoCaption: 'Sample photo: rear roof slope, taken from the yard',
    reading: {
      quality: 'good',
      observations: [
        {
          kind: 'visible_condition',
          text: 'Several shingles appear to be missing near the ridge',
          certainty: 'likely',
        },
        {
          kind: 'visible_condition',
          text: 'Darker area below the gap that may be exposed underlayment',
          certainty: 'possible',
        },
        {
          kind: 'visible_condition',
          text: 'Metal flashing beside the vent looks lifted on one edge',
          certainty: 'possible',
        },
        {
          kind: 'setting',
          text: 'Single-storey pitched roof with asphalt shingles',
          certainty: 'likely',
        },
      ],
      equipment: null,
      summary:
        'A patch of shingles appears to be missing near the ridge of a single-storey roof, with flashing that may be lifted beside a vent.',
    },
    pricebook: [
      {
        description: 'Emergency tarp and leak stop',
        quantity: 1,
        unitAmountCents: 38_500,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Shingle replacement, per 100 sq ft',
        quantity: 1.5,
        unitAmountCents: 42_500,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Flashing repair',
        quantity: 1,
        unitAmountCents: 18_000,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Attic moisture inspection',
        quantity: 1,
        unitAmountCents: 9_500,
        taxable: false,
        onQuote: true,
      },
      {
        description: 'Full roof replacement survey',
        quantity: 1,
        unitAmountCents: 25_000,
        taxable: false,
        onQuote: false,
      },
    ],
    taxRateBps: 825,
    currency: 'USD',
  },
  {
    id: 'hvac',
    title: 'AC not cooling diagnostic',
    trade: 'Heating and cooling',
    business: 'Cool Harbor Air',
    businessNumber: '(555) 010-0110',
    customer: 'Marcus Bell',
    customerNumber: '(555) 010-0157',
    moment: 'Saturday 2:15pm, both technicians on calls',
    customerMessage:
      'The AC is running but the house won’t get below 82. Outside unit is on and making a humming noise. It’s about 12 years old.',
    photoCaption: 'Sample photo: outdoor unit beside the house',
    reading: {
      quality: 'good',
      observations: [
        {
          kind: 'equipment',
          text: 'Outdoor condenser unit with a top fan',
          certainty: 'likely',
        },
        {
          kind: 'visible_condition',
          text: 'Leaves and debris appear packed against the side fins',
          certainty: 'likely',
        },
        {
          kind: 'visible_condition',
          text: 'Some fins on the lower corner look bent',
          certainty: 'possible',
        },
        {
          kind: 'setting',
          text: 'Unit sits close to a fence with shrubs on two sides',
          certainty: 'likely',
        },
      ],
      equipment: { type: 'Outdoor condenser unit', brand: null, model: null },
      summary:
        'An outdoor condenser unit with debris against its side fins and little clear space around it. The label is not readable in this photo.',
    },
    pricebook: [
      {
        description: 'Diagnostic visit',
        quantity: 1,
        unitAmountCents: 12_900,
        taxable: false,
        onQuote: true,
      },
      {
        description: 'Condenser coil cleaning',
        quantity: 1,
        unitAmountCents: 14_000,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Air filter replacement',
        quantity: 2,
        unitAmountCents: 2_450,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Refrigerant top-up, per lb',
        quantity: 1,
        unitAmountCents: 9_500,
        taxable: true,
        onQuote: false,
      },
      {
        description: 'Capacitor replacement',
        quantity: 1,
        unitAmountCents: 18_500,
        taxable: true,
        onQuote: false,
      },
    ],
    taxRateBps: 700,
    currency: 'USD',
  },
  {
    id: 'pipe',
    title: 'Burst pipe emergency',
    trade: 'Plumbing',
    business: 'Brightwater Plumbing',
    businessNumber: '(555) 010-0120',
    customer: 'Priya Nair',
    customerNumber: '(555) 010-0163',
    moment: 'Sunday 11:05pm, office closed',
    customerMessage:
      'A pipe under the kitchen sink has burst and there is water all over the floor. I’ve turned the water off at the street. Please help tonight if you can.',
    photoCaption: 'Sample photo: cabinet under the kitchen sink',
    reading: {
      quality: 'good',
      observations: [
        {
          kind: 'visible_condition',
          text: 'Water appears to be spraying from a split in a copper pipe',
          certainty: 'likely',
        },
        {
          kind: 'visible_condition',
          text: 'Standing water on the cabinet floor',
          certainty: 'likely',
        },
        {
          kind: 'equipment',
          text: 'Shut-off valve below the split looks corroded',
          certainty: 'possible',
        },
        {
          kind: 'setting',
          text: 'Under-sink cabinet with a wooden base',
          certainty: 'likely',
        },
      ],
      equipment: null,
      summary:
        'A copper pipe under a kitchen sink appears to be split and spraying, with standing water on the cabinet floor.',
    },
    pricebook: [
      {
        description: 'Emergency call-out, after hours',
        quantity: 1,
        unitAmountCents: 19_500,
        taxable: false,
        onQuote: true,
      },
      {
        description: 'Burst pipe repair, copper, up to 3 ft',
        quantity: 1,
        unitAmountCents: 34_000,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Shut-off valve replacement',
        quantity: 1,
        unitAmountCents: 16_500,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Drying equipment, per day',
        quantity: 2,
        unitAmountCents: 7_500,
        taxable: true,
        onQuote: true,
      },
      {
        description: 'Cabinet base replacement',
        quantity: 1,
        unitAmountCents: 22_000,
        taxable: true,
        onQuote: false,
      },
    ],
    taxRateBps: 600,
    currency: 'USD',
  },
];
