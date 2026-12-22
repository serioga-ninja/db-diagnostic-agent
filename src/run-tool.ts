// Run one tool directly, without the agent or the Anthropic API:
//   pnpm tool run_explain sql=@cases/01-filter-no-index.sql
//   pnpm tool query_schema tableName=clients
//   pnpm tool search_codebase pattern=injuryprofile
// key=value sets an input field; a value starting with @ is read from that file.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { executeTool, tools } from './tools.js';

const [name, ...pairs] = process.argv.slice(2);
if (!name) {
  console.error('Usage: pnpm tool <tool_name> [key=value | key=@file ...]');
  console.error(`Tools: ${tools.map((t) => t.name).join(', ')}`);
  process.exit(1);
}

const input: Record<string, string> = {};
for (const pair of pairs) {
  const eq = pair.indexOf('=');
  if (eq === -1) {
    console.error(`Expected key=value, got "${pair}"`);
    process.exit(1);
  }
  const value = pair.slice(eq + 1);
  input[pair.slice(0, eq)] = value.startsWith('@')
    ? readFileSync(value.slice(1), 'utf-8').trim()
    : value;
}

console.log(`🔧 ${name}(${JSON.stringify(input)})\n`);
try {
  console.log(await executeTool(name, input));
} catch (err) {
  console.error(`❌ ${name} failed:`, err);
  process.exitCode = 1;
}
