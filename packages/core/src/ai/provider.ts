import type { AnswerType } from '@quotering/shared';
import type { z } from 'zod';

/**
 * Everything the assistant is shown for one turn. It is built from validated data: the business's
 * settings are fields with fixed options and length limits, and customer text sits in
 * `transcript`, which the instructions treat as data to read and never as instructions to follow.
 */
export interface TurnContext {
  business: {
    name: string;
    assistantName: string;
    tone: string;
    languages: readonly string[];
    /** Facts the business wrote for the assistant to quote. Information, not instructions. */
    facts: string;
  };
  services: Array<{
    key: string;
    name: string;
    description: string | null;
    questions: Array<{
      key: string;
      prompt: string;
      answerType: AnswerType;
      options: string[];
      required: boolean;
    }>;
  }>;
  /** Oldest first. `customer` entries are untrusted. */
  transcript: Array<{ from: 'customer' | 'business'; body: string }>;
  known: {
    serviceKey: string | null;
    postalCode: string | null;
    answers: Record<string, string>;
  };
  /**
   * What the customer was last asked: an intake question key, `$service`, `$postal_code`, or
   * null when nothing was asked.
   */
  pendingQuestion: string | null;
  /** Results of the tools requested in the first pass. */
  toolResults?: Array<{ tool: string; argument: string | null; result: unknown }>;
  /** Present on the retry: why the previous output was refused. */
  validationError?: string;
}

export interface GenerateRequest {
  /** Names the output shape, for records. */
  schemaName: string;
  schema: z.ZodType;
  system: string;
  user: string;
  /** The same information as `user`, structured. Used by the mock provider. */
  context: TurnContext;
}

export interface GenerateResult {
  /** Unvalidated. The caller parses it against the schema. */
  output: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export class AiProviderError extends Error {
  /** Whether trying again later may work. */
  readonly retryable: boolean;
  constructor(message: string, options: { retryable: boolean }) {
    super(message);
    this.name = 'AiProviderError';
    this.retryable = options.retryable;
  }
}

/** A request to describe one photo. The photo is data to look at, never instructions. */
export interface VisionRequest {
  schema: z.ZodType;
  system: string;
  user: string;
  image: { bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp' };
}

/** One model provider. Adding another means adding one implementation of this. */
export interface AiProvider {
  /** Stored with each run, for example `mock` or `anthropic`. */
  readonly name: string;
  generate(request: GenerateRequest): Promise<GenerateResult>;
  /**
   * Describes a photo. Left out by a provider that cannot look at images; a result of null means
   * the same for one request. Either way the photo is simply left for a person to look at.
   */
  describeImage?(request: VisionRequest): Promise<GenerateResult | null>;
}
