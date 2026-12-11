import type { AppConfig } from '../config';
import { createAnthropicProvider } from './anthropic';
import { MockAiProvider } from './mock';
import type { AiProvider } from './provider';

/**
 * The provider the configuration asks for. A real model is used only when it is named
 * explicitly and a key is present; in every other case the rule-based mock answers and no
 * request leaves the system.
 */
export function createAiProvider(config: AppConfig): AiProvider {
  if (config.AI_PROVIDER === 'anthropic' && config.ANTHROPIC_API_KEY) {
    return createAnthropicProvider({ apiKey: config.ANTHROPIC_API_KEY, model: config.AI_MODEL });
  }
  return new MockAiProvider();
}
