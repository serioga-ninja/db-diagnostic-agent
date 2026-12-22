import Anthropic from '@anthropic-ai/sdk';
import type { ChatSession, LLMProvider, ToolSpec, Turn, TurnInput, Usage } from './provider.js';

// $ per million tokens (first-party API). A model missing here gets no cost.
const PRICES: Record<
  string,
  { input: number; output: number; cacheWrite: number; cacheRead: number }
> = {
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};

function toUsage(model: string, usage: Anthropic.Usage): Usage {
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const price = PRICES[model];
  return {
    // input_tokens excludes cached tokens on the Messages API
    inputTokens: usage.input_tokens + cacheWrite + cacheRead,
    outputTokens: usage.output_tokens,
    costUsd: price
      ? (usage.input_tokens * price.input +
          cacheWrite * price.cacheWrite +
          cacheRead * price.cacheRead +
          usage.output_tokens * price.output) /
        1_000_000
      : undefined,
  };
}

export class AnthropicProvider implements LLMProvider {
  readonly name = 'claude';
  // created after tracing.ts registered the tracer provider: the SDK sends its spans there
  private readonly client = new Anthropic();

  constructor(
    readonly model: string,
    private readonly maxTokens = 4000,
  ) {}

  async check(): Promise<void> {
    await this.client.models.retrieve(this.model);
  }

  startChat({ system, tools }: { system: string; tools: ToolSpec[] }): ChatSession {
    const anthropicTools: Anthropic.Tool[] = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    }));
    // the assistant content goes back exactly as returned, thinking blocks included
    const messages: Anthropic.MessageParam[] = [];

    return {
      send: async (input: TurnInput): Promise<Turn> => {
        messages.push(
          'userText' in input
            ? { role: 'user', content: input.userText }
            : {
                role: 'user',
                content: input.toolResults.map((result) => ({
                  type: 'tool_result' as const,
                  tool_use_id: result.id,
                  content: result.content,
                  ...(result.isError ? { is_error: true } : {}),
                })),
              },
        );

        const response = await this.client.messages.create({
          model: this.model,
          max_tokens: this.maxTokens,
          system,
          tools: anthropicTools,
          messages,
        });
        // the API rejects an assistant message without content, so an empty reply is not kept
        if (response.content.some((block) => block.type === 'text' || block.type === 'tool_use')) {
          messages.push({ role: 'assistant', content: response.content });
        }

        return {
          text: response.content
            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
            .join('\n'),
          toolCalls: response.content.flatMap((block) =>
            block.type === 'tool_use'
              ? [{ id: block.id, name: block.name, input: block.input }]
              : [],
          ),
          stopReason: response.stop_reason ?? 'unknown',
          usage: toUsage(this.model, response.usage),
          raw: response,
        };
      },
    };
  }
}
