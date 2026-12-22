import 'dotenv/config';
// before any model client is created: registers the tracer provider their spans go to
import { shutdownTracing } from './tracing.js';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runAgent } from './agent.js';
import { config } from './config.js';
import { createProvider } from './llm/index.js';

const { values, positionals } = parseArgs({
  options: { model: { type: 'string', short: 'm' }, file: { type: 'string', short: 'f' } },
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

const query = await resolveQuery();
try {
  const result = await runAgent(query, createProvider(values.model ?? config.AGENT_MODEL));
  if (result.error) process.exitCode = 1;
} finally {
  await shutdownTracing();
}
