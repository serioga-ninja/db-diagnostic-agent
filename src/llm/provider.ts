// What the agent loop needs from a model, whoever serves it. Each provider keeps the conversation
// in its own wire format (Claude's thinking blocks must go back exactly as they came), so the
// agent only ever sees turns: text, tool calls, usage.

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  inputError?: string; // the model sent arguments that are not valid JSON
}

export interface ToolResult {
  id: string;
  content: string;
  isError: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number; // undefined when the price of the model is unknown
}

export interface Turn {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
  usage: Usage;
  raw: unknown; // the reply as the server sent it, kept when the turn turns out empty
}

export type TurnInput = { userText: string } | { toolResults: ToolResult[] };

export interface ChatSession {
  send(input: TurnInput): Promise<Turn>;
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  check(): Promise<void>; // throws when the server, the key or the model is not usable
  startChat(options: { system: string; tools: ToolSpec[] }): ChatSession;
}
