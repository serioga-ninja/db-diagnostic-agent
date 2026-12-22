import { config } from '../config.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import type { LLMProvider } from './provider.js';

export const PROVIDER_NAMES = ['claude', 'local'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export function createProvider(name: ProviderName): LLMProvider {
  return name === 'claude'
    ? new AnthropicProvider(config.AGENT_MODEL)
    : new OpenAICompatibleProvider(config.LOCAL_LLM_MODEL, config.LOCAL_LLM_BASE_URL);
}

export type { LLMProvider } from './provider.js';
