import 'dotenv/config';
// before any model client is created: registers the tracer provider their spans go to
import { shutdownTracing } from './tracing.js';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runAgent, type AgentEvent, type AgentResult } from './agent.js';
import { config } from './config.js';
import { createProvider } from './llm/index.js';

const { values, positionals } = parseArgs({
  options: {
    model: { type: 'string', short: 'm' },
    file: { type: 'string', short: 'f' },
    json: { type: 'boolean' }, // one JSON event per line on stdout, for ui/app.py
  },
  allowPositionals: true,
});

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}

function printUsage() {
  console.error('Usage: tsx src/index.ts [--model name] "why is the orders query slow?"');
  console.error('   or: tsx src/index.ts [--model name] --file query.txt');
  console.error('   or: cat query.txt | tsx src/index.ts [--model name]');
}

async function resolveQuery(): Promise<string> {
  if (values.file) return readFileSync(values.file, 'utf-8').trim();
  if (positionals[0]) return positionals[0];

  if (!process.stdin.isTTY) {
    const stdinQuery = await readStdin();
    if (stdinQuery) return stdinQuery;
  }

  printUsage();
  process.exit(1);
}

type CliEvent =
  | AgentEvent
  | { type: 'start'; model: string; maxSteps: number }
  | { type: 'result'; result: AgentResult }
  | { type: 'failed'; message: string };

function printEvent(event: CliEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}
// stdout then carries events only: the log goes to stderr
if (values.json) console.log = console.error;

const query = await resolveQuery();
try {
  const provider = createProvider(values.model ?? config.AGENT_MODEL);
  if (values.json) {
    printEvent({ type: 'start', model: provider.model, maxSteps: config.MAX_STEPS });
    await provider.check(); // a wrong name or key gets a clear message, not a failed run
  }
  const result = await runAgent(query, provider, values.json ? { onEvent: printEvent } : {});
  if (values.json) printEvent({ type: 'result', result });
  if (result.error) process.exitCode = 1;
} catch (err) {
  if (!values.json) throw err;
  printEvent({ type: 'failed', message: (err as Error).message });
  process.exitCode = 1;
} finally {
  await shutdownTracing();
}
