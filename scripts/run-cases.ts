// pnpm cases                      every case on every provider
// pnpm cases 07                   cases whose file name starts with "07"
// pnpm cases --providers local    one provider (claude, local or both: claude,local)
// Reports go to results/<model>/<case>.md, the last run's table to results/summary.md.
import 'dotenv/config';
// before any model client is created: registers the tracer provider their spans go to
import { shutdownTracing } from '../src/tracing.js';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { runAgent, type AgentResult } from '../src/agent.js';
import { createProvider, PROVIDER_NAMES, type ProviderName } from '../src/llm/index.js';

const args = process.argv.slice(2);
const providersFlag = args.indexOf('--providers');
const providerNames = (
  providersFlag === -1 ? [...PROVIDER_NAMES] : (args[providersFlag + 1] ?? '').split(',')
) as ProviderName[];
const unknown = providerNames.filter((name) => !PROVIDER_NAMES.includes(name));
if (unknown.length > 0) {
  console.error(`Unknown provider: ${unknown.join(', ')}. Use ${PROVIDER_NAMES.join(', ')}.`);
  process.exit(1);
}
const providersValue = providersFlag === -1 ? -1 : providersFlag + 1;
const only = args.find((arg, i) => !arg.startsWith('--') && i !== providersValue) ?? '';

const files = readdirSync('cases').filter((f) => f.endsWith('.json') && f.startsWith(only));
const providers = providerNames.map(createProvider);
// a folder per model, not per provider: another local model must not overwrite the last one's
const resultsDir = (model: string) => `results/${model.split('/').at(-1)}`;
for (const provider of providers) mkdirSync(resultsDir(provider.model), { recursive: true });

const rows: { caseName: string; result: AgentResult }[] = [];

try {
  for (const file of files) {
    const caseName = file.replace('.json', '');
    const { sql, expected } = JSON.parse(readFileSync(`cases/${file}`, 'utf-8'));

    for (const provider of providers) {
      console.log(`\n##### ${caseName} · ${provider.name}`);
      // only the SQL goes to the agent, "expected" stays here
      const result = await runAgent(`Why is this query slow?\n\n${sql}`, provider, {
        tags: [`case:${caseName}`],
      });
      rows.push({ caseName, result });
      writeFileSync(
        `${resultsDir(provider.model)}/${caseName}.md`,
        caseReport(caseName, expected, result),
      );
      // after every run, so an interrupted batch keeps what it finished
      writeFileSync('results/summary.md', summary(rows));
      writeFileSync('results/summary.json', JSON.stringify(rows, null, 2));
    }
  }
  console.log(`\nDone: results/summary.md`);
} finally {
  await shutdownTracing();
}

function metrics(r: AgentResult) {
  return {
    report: r.error ? `❌ ${r.stopReason}` : r.finished ? '✅' : `⚠️ ${r.stopReason}`,
    steps: String(r.steps),
    tools: `${r.toolCalls.length} (${r.toolCalls.filter((c) => c.error).length} err)`,
    tokens: `${r.inputTokens.toLocaleString('en')} / ${r.outputTokens.toLocaleString('en')}`,
    time: `${(r.durationMs / 1000).toFixed(1)} s`,
    cost: r.costUsd === undefined ? '?' : `$${r.costUsd.toFixed(4)}`,
  };
}

function caseReport(caseName: string, expected: string, r: AgentResult): string {
  const m = metrics(r);
  const calls = r.toolCalls
    .map(
      (c, i) =>
        `${i + 1}. step ${c.step} · \`${c.name}\` \`${JSON.stringify(c.input)}\`` +
        (c.error ? `\n   ❌ ${c.error.split('\n')[0]}` : ''),
    )
    .join('\n');
  return [
    `# ${caseName} · ${r.provider} (${r.model})`,
    `| report | steps | tool calls | tokens in / out | time | cost |\n|---|---|---|---|---|---|\n| ${m.report} | ${m.steps} | ${m.tools} | ${m.tokens} | ${m.time} | ${m.cost} |`,
    `## Expected\n\n${expected}`,
    ...(r.error ? [`## Error\n\n${r.error}`] : []),
    `## ${r.finished || !r.report ? 'Report' : 'Draft, not backed by a query plan'}\n\n${r.report ?? '(none)'}`,
    `## Tool calls\n\n${calls || '(none)'}`,
    ...r.emptyReplies.map(
      ({ step, raw }) =>
        `## Empty reply at step ${step}\n\n\`\`\`json\n${JSON.stringify(raw, null, 2)}\n\`\`\``,
    ),
  ].join('\n\n');
}

function summary(all: { caseName: string; result: AgentResult }[]): string {
  const lines = [
    '| case | provider | report | steps | tool calls | tokens in / out | time | cost |',
    '|---|---|---|---|---|---|---|---|',
    ...all.map(({ caseName, result }) => {
      const m = metrics(result);
      return `| ${caseName} | ${result.provider} | ${m.report} | ${m.steps} | ${m.tools} | ${m.tokens} | ${m.time} | ${m.cost} |`;
    }),
  ];

  const totals = [...new Set(all.map((row) => row.result.provider))].map((name) => {
    const runs = all.map((row) => row.result).filter((r) => r.provider === name);
    const sum = (pick: (r: AgentResult) => number) => runs.reduce((s, r) => s + pick(r), 0);
    const cost = runs.some((r) => r.costUsd === undefined)
      ? '?'
      : `$${sum((r) => r.costUsd ?? 0).toFixed(4)}`;
    return `| ${name} (${runs[0]?.model}) | ${runs.filter((r) => r.finished).length}/${runs.length} | ${sum((r) => r.steps)} | ${sum((r) => r.toolCalls.length)} (${sum((r) => r.toolCalls.filter((c) => c.error).length)} err) | ${sum((r) => r.inputTokens).toLocaleString('en')} / ${sum((r) => r.outputTokens).toLocaleString('en')} | ${(sum((r) => r.durationMs) / 1000).toFixed(0)} s | ${cost} |`;
  });

  return [
    '# Claude vs local model',
    '## Totals',
    '| provider | reports | steps | tool calls | tokens in / out | time | cost |\n|---|---|---|---|---|---|---|\n' +
      totals.join('\n'),
    '## By case',
    lines.join('\n'),
  ].join('\n\n');
}
