import { config } from '../config.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import type { LLMProvider } from './provider.js';

// The model name decides who serves it: claude-* is Anthropic, anything else the
// OpenAI-compatible server. "claude:" or "local:" in front overrides that, e.g. for a local model
// whose own name starts with claude-.
export function createProvider(model: string): LLMProvider {
  const [, prefix, name = model] = /^(claude|local):(.+)$/.exec(model) ?? [];
  return prefix === 'claude' || (prefix === undefined && name.startsWith('claude-'))
    ? new AnthropicProvider(name)
    : new OpenAICompatibleProvider(name, config.LOCAL_LLM_BASE_URL);
}

export type { LLMProvider } from './provider.js';
