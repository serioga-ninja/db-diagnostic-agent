// pnpm cases                                          every case on AGENT_MODEL
// pnpm cases 07                                       cases whose file name starts with "07"
// pnpm cases --model gpt-oss-20b --model qwen/qwen3.5-9b   several models, one after another
// pnpm cases --set tuning                             the cases in cases/tuning/ instead of cases/
// The model name decides who serves it (see createProvider).
// Reports go to results/<model>/<case>.md, the last run's table to results/summary.md.
import 'dotenv/config';
// before any model client is created: registers the tracer provider their spans go to
import { shutdownTracing } from '../src/tracing.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { draftTitle, runAgent, type AgentResult } from '../src/agent.js';
import { config } from '../src/config.js';
import { createProvider } from '../src/llm/index.js';

const { values, positionals } = parseArgs({
  options: {
    model: { type: 'string', short: 'm', multiple: true },
    set: { type: 'string', short: 's' },
  },
  allowPositionals: true,
});
// "a,b" works too, but PowerShell splits it into two arguments unless it is quoted
const models = (values.model ?? [config.AGENT_MODEL]).flatMap((m) => m.split(',')).filter(Boolean);
const providers = [...new Set(models)].map(createProvider);

const only = positionals[0] ?? '';
const casesDir = values.set ? `cases/${values.set}` : 'cases';
if (!existsSync(casesDir)) {
  console.error(`No folder ${casesDir}`);
  process.exit(1);
}
const files = readdirSync(casesDir).filter((f) => f.endsWith('.json') && f.startsWith(only));
if (files.length === 0) {
  console.error(`No ${casesDir}/${only}*.json`);
  process.exit(1);
}

// a wrong name or key stops the batch here, not after ten failed cases per model
const checks = await Promise.allSettled(providers.map((provider) => provider.check()));
const problems = checks.flatMap((check, i) =>
  check.status === 'rejected'
    ? [`❌ ${providers[i]?.model}: ${(check.reason as Error).message}`]
    : [],
);
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}

// a folder per model, so models never overwrite each other; ":" (Ollama tags) is not allowed in
// Windows file names
const resultsDir = (model: string) =>
  `results/${(model.split('/').at(-1) ?? model).replaceAll(':', '-')}`;
for (const provider of providers) mkdirSync(resultsDir(provider.model), { recursive: true });

const rows: { caseName: string; result: AgentResult }[] = [];

try {
  // model by model, not case by case: the GPU holds one local model, and switching means a reload
  for (const provider of providers) {
    for (const file of files) {
      const caseName = file.replace('.json', '');
      const { sql, expected } = JSON.parse(readFileSync(`${casesDir}/${file}`, 'utf-8'));

      console.log(`\n##### ${caseName} · ${provider.model}`);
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
  const accepted = r.unconfirmedIndexes.length > 0 ? '⚠️ unconfirmed index' : '✅';
  return {
    report: r.error ? `❌ ${r.stopReason}` : r.finished ? accepted : `⚠️ ${r.stopReason}`,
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
        (c.error ? `\n   ❌ ${c.error.split('\n')[0]}` : '') +
        (c.verdict ? `\n   → ${c.verdict}` : ''),
    )
    .join('\n');
  return [
    `# ${caseName} · ${r.provider} (${r.model})`,
    `| report | steps | tool calls | tokens in / out | time | cost |\n|---|---|---|---|---|---|\n| ${m.report} | ${m.steps} | ${m.tools} | ${m.tokens} | ${m.time} | ${m.cost} |`,
    `## Expected\n\n${expected}`,
    ...(r.error ? [`## Error\n\n${r.error}`] : []),
    `## ${r.finished || !r.report ? 'Report' : draftTitle(r)}\n\n${r.report ?? '(none)'}`,
    ...(r.unconfirmedIndexes.length > 0
      ? [
          `## Not confirmed by check_index\n\n${r.unconfirmedIndexes.map(({ statement, reason }) => `- \`${statement}\`\n  ${reason}`).join('\n')}`,
        ]
      : []),
    `## Tool calls\n\n${calls || '(none)'}`,
    ...r.emptyReplies.map(
      ({ step, raw }) =>
        `## Empty reply at step ${step}\n\n\`\`\`json\n${JSON.stringify(raw, null, 2)}\n\`\`\``,
    ),
  ].join('\n\n');
}

function summary(all: { caseName: string; result: AgentResult }[]): string {
  const lines = [
    '| case | model | report | steps | tool calls | tokens in / out | time | cost |',
    '|---|---|---|---|---|---|---|---|',
    ...all.map(({ caseName, result }) => {
      const m = metrics(result);
      return `| ${caseName} | ${result.model} | ${m.report} | ${m.steps} | ${m.tools} | ${m.tokens} | ${m.time} | ${m.cost} |`;
    }),
  ];

  const totals = [...new Set(all.map((row) => row.result.model))].map((model) => {
    const runs = all.map((row) => row.result).filter((r) => r.model === model);
    const sum = (pick: (r: AgentResult) => number) => runs.reduce((s, r) => s + pick(r), 0);
    const cost = runs.some((r) => r.costUsd === undefined)
      ? '?'
      : `$${sum((r) => r.costUsd ?? 0).toFixed(4)}`;
    return `| ${model} | ${runs.filter((r) => r.finished).length}/${runs.length} | ${sum((r) => r.steps)} | ${sum((r) => r.toolCalls.length)} (${sum((r) => r.toolCalls.filter((c) => c.error).length)} err) | ${sum((r) => r.inputTokens).toLocaleString('en')} / ${sum((r) => r.outputTokens).toLocaleString('en')} | ${(sum((r) => r.durationMs) / 1000).toFixed(0)} s | ${cost} |`;
  });

  return [
    '# Cases by model',
    '## Totals',
    '| model | reports | steps | tool calls | tokens in / out | time | cost |\n|---|---|---|---|---|---|---|\n' +
      totals.join('\n'),
    '## By case',
    lines.join('\n'),
  ].join('\n\n');
}
