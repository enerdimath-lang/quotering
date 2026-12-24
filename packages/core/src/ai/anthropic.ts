import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import {
  AiProviderError,
  type AiProvider,
  type GenerateRequest,
  type GenerateResult,
  type VisionRequest,
} from './provider';

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  /** Replaceable in tests. */
  client?: Pick<Anthropic, 'beta'>;
  /** Carries the SDK's requests. Used to log each call; the SDK's own when absent. */
  fetch?: typeof fetch;
}

type UserContent = string | Anthropic.Beta.BetaContentBlockParam[];

/**
 * Claude through the official SDK. Used only when the configuration names this provider and
 * supplies a key. The response is constrained to the request's schema by the API, and is still
 * validated by the caller.
 */
export function createAnthropicProvider(options: AnthropicProviderOptions): AiProvider {
  const client =
    options.client ??
    new Anthropic({
      apiKey: options.apiKey,
      // A customer is waiting for the reply. One retry, then the job queue backs off and retries.
      timeout: 45_000,
      maxRetries: 1,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });

  async function run(input: {
    schema: z.ZodType;
    system: string;
    content: UserContent;
  }): Promise<GenerateResult> {
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await client.beta.messages.create({
        model: options.model,
        // If the model declines a request, the API re-runs it on a fallback model in the same
        // call instead of leaving the customer without an answer.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        max_tokens: 8000,
        // A short classification of a short conversation: depth beyond this adds latency a
        // waiting customer feels, without changing the reading.
        output_config: { effort: 'low', format: zodOutputFormat(input.schema) },
        // The instructions never change, so they can be cached across turns and businesses.
        system: [{ type: 'text', text: input.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: input.content }],
      });
    } catch (error) {
      if (
        error instanceof Anthropic.RateLimitError ||
        error instanceof Anthropic.APIConnectionError ||
        error instanceof Anthropic.InternalServerError
      ) {
        throw new AiProviderError('The model provider is temporarily unavailable', {
          retryable: true,
        });
      }
      if (error instanceof Anthropic.APIError) {
        // The status only: provider messages can quote the request.
        throw new AiProviderError(`The model provider refused the request (${error.status})`, {
          retryable: false,
        });
      }
      throw new AiProviderError('The model provider could not be reached', { retryable: true });
    }

    if (response.stop_reason === 'refusal') {
      throw new AiProviderError('The model declined to answer', { retryable: false });
    }
    if (response.stop_reason === 'max_tokens') {
      throw new AiProviderError('The model ran out of room', { retryable: false });
    }
    const text = response.content.find(
      (block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text',
    )?.text;
    let output: unknown = null;
    try {
      output = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      // Left as null: the caller's validation reports it and retries once.
    }
    return {
      output,
      model: response.model,
      inputTokens:
        response.usage.input_tokens +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0),
      outputTokens: response.usage.output_tokens,
    };
  }

  return {
    name: 'anthropic',
    generate: (request: GenerateRequest) =>
      run({ schema: request.schema, system: request.system, content: request.user }),
    describeImage: (request: VisionRequest) =>
      run({
        schema: request.schema,
        system: request.system,
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: request.image.contentType,
              data: request.image.bytes.toString('base64'),
            },
          },
          { type: 'text', text: request.user },
        ],
      }),
  };
}
