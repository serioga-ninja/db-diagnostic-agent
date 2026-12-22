import 'dotenv/config';
// before any model client is created: registers the tracer provider their spans go to
import { shutdownTracing } from './tracing.js';
import { readFileSync } from 'node:fs';
import { runAgent } from './agent.js';
import { config } from './config.js';
import { createProvider } from './llm/index.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}

function printUsage() {
  console.error('Usage: tsx src/index.ts "why is the orders query slow?"');
  console.error('       (LLM_PROVIDER=local runs it on the local model instead of Claude)');
  console.error('   or: tsx src/index.ts --file query.txt');
  console.error('   or: cat query.txt | tsx src/index.ts');
}

async function resolveQuery(): Promise<string> {
  const args = process.argv.slice(2);
  const fileFlagIndex = args.findIndex((a) => a === '--file' || a === '-f');

  if (fileFlagIndex !== -1) {
    const filePath = args[fileFlagIndex + 1];
    if (!filePath) {
      console.error('Error: --file requires a path argument');
      process.exit(1);
    }
    return readFileSync(filePath, 'utf-8').trim();
  }

  if (args[0]) {
    return args[0];
  }

  if (!process.stdin.isTTY) {
    const stdinQuery = await readStdin();
    if (stdinQuery) return stdinQuery;
  }

  printUsage();
  process.exit(1);
}

const query = await resolveQuery();
try {
  const result = await runAgent(query, createProvider(config.LLM_PROVIDER));
  if (result.error) process.exitCode = 1;
} finally {
  await shutdownTracing();
}
