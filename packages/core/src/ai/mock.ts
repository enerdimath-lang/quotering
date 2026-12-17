import {
  normaliseForMatching,
  type AiTurnOutput,
  type CustomerType,
  type Intent,
  type Sentiment,
  type Urgency,
} from '@quotering/shared';
import type {
  AiProvider,
  GenerateRequest,
  GenerateResult,
  TurnContext,
  VisionRequest,
} from './provider';

/** An output to return as it is, an `Error` to throw, or a function of the request. */
type Scripted = unknown;

const has = (text: string, pattern: RegExp) => pattern.test(text);

const POSTAL_PATTERNS = [
  /\b\d{5}(?:-\d{4})?\b/, // US
  /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/i, // UK
  /\b[A-Z]\d[A-Z] ?\d[A-Z]\d\b/i, // CA
  /\b\d{4}\b/, // AU
];

function findPostalCode(text: string): string | null {
  for (const pattern of POSTAL_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0].toUpperCase();
  }
  return null;
}

/** The service whose name shares the most words with what the customer wrote. */
function matchService(context: TurnContext, customerText: string): string | null {
  const words = new Set(normaliseForMatching(customerText).split(' '));
  let best: { key: string; score: number } | null = null;
  for (const service of context.services) {
    const tokens = normaliseForMatching(`${service.name} ${service.key}`)
      .split(' ')
      .filter((token) => token.length > 3);
    const score = new Set(tokens.filter((token) => words.has(token))).size;
    if (score > 0 && (!best || score > best.score)) best = { key: service.key, score };
  }
  return best?.key ?? null;
}

function detectLanguage(context: TurnContext, text: string): AiTurnOutput['language'] {
  const allowed = context.business.languages;
  const first = (allowed[0] ?? 'en') as AiTurnOutput['language'];
  if (allowed.includes('es') && has(text, /\b(hola|gracias|necesito|tengo|por favor|ayuda)\b/)) {
    return 'es';
  }
  if (allowed.includes('fr') && has(text, /\b(bonjour|merci|besoin|svp|sil vous plait)\b/)) {
    return 'fr';
  }
  return allowed.includes('en') ? 'en' : first;
}

/**
 * A stand-in for a language model that works by fixed rules. It is the default provider: tests,
 * local development and any deployment without a configured model use it. It reads the same
 * context a real model would and returns the same shape, so everything around the model is
 * exercised for real.
 *
 * Tests can queue exact outputs with `script`, including malformed ones.
 */
export class MockAiProvider implements AiProvider {
  readonly name = 'mock';
  /** Outputs to return next, in order, before falling back to the rules. */
  readonly script: Scripted[] = [];
  /** Every request received, for assertions. */
  readonly requests: GenerateRequest[] = [];
  /** Runs while the "model" is working, so a test can change something in that moment. */
  beforeAnswer: (() => Promise<void>) | null = null;

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    this.requests.push(request);
    if (this.beforeAnswer) await this.beforeAnswer();
    const usage = {
      model: 'mock-rules-1',
      inputTokens: Math.ceil(request.user.length / 4),
      outputTokens: 60,
    };
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    if (next !== undefined) {
      const output: unknown =
        typeof next === 'function'
          ? (next as (request: GenerateRequest) => unknown)(request)
          : next;
      return { output, ...usage };
    }
    return { output: this.read(request.context), ...usage };
  }

  /** Image readings to return next, in order. With none queued, images are not read at all. */
  readonly visionScript: Scripted[] = [];
  readonly visionRequests: VisionRequest[] = [];

  /**
   * Rules cannot look at a photo, and inventing observations would be worse than giving none. So
   * the mock reads an image only when a test has queued the reading; otherwise it answers null,
   * which the caller records as "no automatic reading".
   */
  describeImage(request: VisionRequest): Promise<GenerateResult | null> {
    this.visionRequests.push(request);
    const next = this.visionScript.shift();
    if (next === undefined) return Promise.resolve(null);
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve({
      output: next,
      model: 'mock-rules-1',
      inputTokens: 0,
      outputTokens: 0,
    });
  }

  clear(): void {
    this.script.length = 0;
    this.requests.length = 0;
    this.visionScript.length = 0;
    this.visionRequests.length = 0;
    this.beforeAnswer = null;
  }

  private read(context: TurnContext): AiTurnOutput {
    const customer = context.transcript.filter((entry) => entry.from === 'customer');
    const last = customer.at(-1)?.body ?? '';
    const lastPlain = normaliseForMatching(last);
    const allPlain = normaliseForMatching(customer.map((entry) => entry.body).join(' '));

    const serviceKey = context.known.serviceKey ?? matchService(context, allPlain);
    const service = context.services.find((candidate) => candidate.key === serviceKey);

    const answers: AiTurnOutput['answers'] = [];
    const pending = context.pendingQuestion;
    const pendingQuestion = service?.questions.find((question) => question.key === pending);
    if (pendingQuestion && last.trim() !== '') {
      answers.push({ questionKey: pendingQuestion.key, value: last.trim().slice(0, 300) });
    }

    // A bare number is only read as a postal code when one was asked for or is named.
    const mayHoldPostal = pending === '$postal_code' || /\b(zip|post ?code|postal)\b/i.test(last);
    let postalCode = mayHoldPostal ? findPostalCode(last) : null;
    if (!postalCode && pending === '$postal_code' && /\d/.test(last) && last.trim().length <= 12) {
      postalCode = last.trim().toUpperCase();
    }

    const wantsHuman = has(
      lastPlain,
      /\b(human|real person|a person|someone real|representative|speak to someone|talk to someone|speak with someone|call me)\b/,
    );
    const sentiment: Sentiment = has(lastPlain, /\b(desperate|scared|terrified|crying|panicking)\b/)
      ? 'distressed'
      : has(lastPlain, /\b(angry|annoyed|ridiculous|terrible|unacceptable|furious|useless)\b/)
        ? 'frustrated'
        : has(lastPlain, /\b(thanks|thank you|great|perfect|gracias|merci)\b/)
          ? 'positive'
          : 'neutral';
    const intent: Intent = has(allPlain, /\b(complain|complaint|refund|compensation)\b/)
      ? 'complaint'
      : has(allPlain, /\b(quote|estimate|how much|price|cost)\b/)
        ? 'quote_request'
        : serviceKey
          ? 'new_job'
          : 'other';
    const urgency: Urgency = has(allPlain, /\b(emergency|right now|immediately)\b/)
      ? 'emergency'
      : has(allPlain, /\b(urgent|urgently|asap|as soon as possible)\b/)
        ? 'urgent'
        : has(allPlain, /\b(today|tomorrow|this week)\b/)
          ? 'soon'
          : has(allPlain, /\b(no rush|whenever|next month|flexible)\b/)
            ? 'flexible'
            : 'unknown';
    const customerType: CustomerType = has(allPlain, /\b(my landlord|i rent|renting|tenant)\b/)
      ? 'tenant'
      : has(allPlain, /\b(my tenant|my rental|i am the landlord|im the landlord)\b/)
        ? 'landlord'
        : has(allPlain, /\b(our office|our shop|my business|our restaurant|our store)\b/)
          ? 'business'
          : has(allPlain, /\b(my house|my home|our house|our home)\b/)
            ? 'homeowner'
            : 'unknown';
    const budget = /\bbudget\b[^.!?\n]{0,60}/i.exec(last)?.[0].trim() ?? null;

    const understood =
      wantsHuman ||
      answers.length > 0 ||
      postalCode !== null ||
      (serviceKey !== null && context.known.serviceKey === null) ||
      intent === 'complaint';

    return {
      intent,
      serviceKey,
      urgency,
      customerType,
      sentiment,
      language: detectLanguage(context, lastPlain),
      wantsHuman,
      postalCode,
      budget,
      answers,
      confidence: understood ? 0.9 : 0.3,
      acknowledgement: understood ? 'Thanks, got it.' : 'Sorry, I did not quite catch that.',
      summary: service
        ? `Customer asked about ${service.name}.`
        : 'Customer got in touch. The service is not clear yet.',
      reason: understood ? 'Matched by fixed rules.' : 'Nothing recognisable in the last message.',
      toolRequests: [],
    };
  }
}
