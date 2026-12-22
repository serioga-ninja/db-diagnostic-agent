// A model behind an OpenAI-compatible chat completions API with function calling:
// LM Studio, Ollama, llama.cpp server, vLLM.
import { startActiveObservation } from '@langfuse/tracing';
import { captureContent } from '../tracing.js';
import type { ChatSession, LLMProvider, ToolCall, ToolSpec, Turn, TurnInput } from './provider.js';

interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ChatCompletion {
  choices: {
    message: { content: string | null; tool_calls?: WireToolCall[] };
    finish_reason: string;
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
}

function toToolCall(call: WireToolCall): ToolCall {
  const base = { id: call.id, name: call.function.name };
  try {
    return { ...base, input: JSON.parse(call.function.arguments || '{}') };
  } catch {
    return { ...base, input: call.function.arguments, inputError: 'arguments are not valid JSON' };
  }
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = 'local';

  constructor(
    readonly model: string,
    private readonly baseUrl: string,
    // thinking models spend part of it on reasoning before they answer
    private readonly maxTokens = 8192,
  ) {}

  async check(): Promise<void> {
    const response = await fetch(`${this.baseUrl}/models`, {
      signal: AbortSignal.timeout(10_000),
    }).catch((err: unknown) => {
      throw new Error(`no answer from ${this.baseUrl}, is the server running?`, { cause: err });
    });
    if (!response.ok) throw new Error(`${this.baseUrl}: ${response.status}`);
    const { data } = (await response.json()) as { data: { id: string }[] };
    const available = data.map((model) => model.id);
    if (!available.includes(this.model)) {
      throw new Error(`not on ${this.baseUrl}, which has: ${available.join(', ') || '(none)'}`);
    }
  }

  startChat({ system, tools }: { system: string; tools: ToolSpec[] }): ChatSession {
    const wireTools = tools.map((tool) => ({
      type: 'function' as const,
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    }));
    const messages: WireMessage[] = [{ role: 'system', content: system }];

    return {
      send: async (input: TurnInput): Promise<Turn> => {
        if ('userText' in input) {
          messages.push({ role: 'user', content: input.userText });
        } else {
          for (const result of input.toolResults) {
            messages.push({ role: 'tool', tool_call_id: result.id, content: result.content });
          }
        }

        const completion = await this.complete(messages, wireTools);
        const choice = completion.choices[0];
        if (!choice) throw new Error(`${this.model} returned no choices`);
        const toolCalls = choice.message.tool_calls ?? [];
        // reasoning normally comes in a separate field; strip it if the server inlined it
        const text = (choice.message.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        // an empty reply is not kept, so the agent's retry follows the last real message
        if (text || toolCalls.length > 0) {
          messages.push({
            role: 'assistant',
            content: choice.message.content,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          });
        }

        return {
          text,
          toolCalls: toolCalls.map(toToolCall),
          stopReason: choice.finish_reason,
          usage: {
            inputTokens: completion.usage?.prompt_tokens ?? 0,
            outputTokens: completion.usage?.completion_tokens ?? 0,
            costUsd: 0, // runs locally
          },
          raw: completion,
        };
      },
    };
  }

  // traced by hand: unlike the Anthropic SDK, a plain fetch emits no generation span
  private complete(messages: WireMessage[], tools: unknown[]): Promise<ChatCompletion> {
    return startActiveObservation(
      'chat.completions',
      async (generation) => {
        generation.update({
          model: this.model,
          modelParameters: { max_tokens: this.maxTokens },
          ...(captureContent ? { input: messages } : {}),
        });

        const response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.model, messages, tools, max_tokens: this.maxTokens }),
          // a local model partly offloaded to the CPU can take ~15 min for max_tokens on a long context
          signal: AbortSignal.timeout(30 * 60_000),
        });
        if (!response.ok) {
          throw new Error(`${this.baseUrl}: ${response.status} ${await response.text()}`);
        }
        const completion = (await response.json()) as ChatCompletion;

        generation.update({
          usageDetails: {
            input: completion.usage?.prompt_tokens ?? 0,
            output: completion.usage?.completion_tokens ?? 0,
          },
          costDetails: { total: 0 }, // keeps Langfuse from pricing it as some hosted Qwen
          ...(captureContent ? { output: completion.choices[0]?.message } : {}),
        });
        return completion;
      },
      { asType: 'generation' },
    );
  }
}
