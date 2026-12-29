import { propagateAttributes, startActiveObservation } from '@langfuse/tracing';
import { config } from './config.js';
import { checkVerdict, IndexRule, type UnconfirmedIndex } from './index-rule.js';
import type { LLMProvider, ToolCall, ToolResult, TurnInput } from './llm/provider.js';
import { executeTool, toolSpecs } from './tools.js';
import { captureContent } from './tracing.js';

const SYSTEM_PROMPT = `You are a database diagnostic agent. Your job is to investigate a slow or
problematic query and find the root cause, then give a concrete recommendation.

Process:
1. Understand the table structure involved (query_schema)
2. Run EXPLAIN ANALYZE on the query to see the actual execution plan (run_explain)
3. Form a hypothesis (e.g. "missing index on user_id causes a sequential scan")
4. If it would help, find where in the codebase this query is triggered from (search_codebase),
   so your recommendation can point to a specific file/location
5. If you want to recommend an index, check it first (check_index). If it does not help, fix it
   and check again, or recommend something else. If it helps only slightly, it is not the main fix:
   look for the main cause further. Do not write that no index helps before check_index has
   rejected one on the table where the plan spends the most lookups (high Actual Loops) or
   discards the most rows, even if that table is already read through an index
6. Give a final, specific recommendation — not generic advice

Before giving the recommendation, check it against these common mistakes:
- Sort order: a B-tree index serves an ORDER BY only if it matches the ORDER BY column by
  column, in order, direction and NULLS FIRST/LAST placement (or is reversed in all of them at
  once, for a backward scan). ASC defaults to NULLS LAST and DESC to NULLS FIRST. Give the index
  the same placement the query gets, explicit or default: a plain DESC needs a DESC (NULLS
  FIRST) index, and DESC NULLS LAST needs the index to say DESC NULLS LAST.
- Immutability: index expressions, partial-index predicates and generated columns may only use
  IMMUTABLE functions, operators and casts, or the DDL fails. Many functions that look pure are
  only STABLE, because their result can depend on session settings or on the types of their
  arguments. Do not assume: if you are not certain an expression is IMMUTABLE, say so and change
  the proposal so it will be accepted. An expression index is used only when the query contains
  the same expression, so show the matching query change.
- Join keys: for every join, check whether the join key is unique on the joined side (a primary
  key or a UNIQUE index; query_schema lists both under indexes). The planner relies on proven
  uniqueness: only then can it remove a LEFT JOIN whose columns the query does not use, and
  estimate the join's row count well. A key that is unique only by convention, with nothing
  enforcing it, gives the planner nothing to go on: recommend a unique index or constraint, and
  note that existing duplicates must be checked before it is created.

Use tools as many times as needed. Stop investigating once you have enough information
to give a confident, specific recommendation — don't call tools unnecessarily.`;

// sent once per run when the model ends its turn with neither text nor tool calls
const EMPTY_REPLY_NUDGE =
  'Your last reply was empty. Write the final report now, based on what you have found so far.';

// sent when the model reports without having seen a plan: such reports state made-up numbers
const NO_PLAN_NUDGE =
  'Report not accepted: run_explain has not succeeded yet, so nothing in it is backed by a real ' +
  'query plan. Call run_explain with the SELECT, fix the call if it returned an error, then write ' +
  'the report again from what the plan shows.';
// then the run ends as "no_plan", e.g. when the query cannot be explained at all
const MAX_NO_PLAN_NUDGES = 2;

const unconfirmedIndexNudge = (indexes: UnconfirmedIndex[]) =>
  `Report not accepted: check_index did not confirm these indexes:
${indexes.map(({ statement, reason }) => `- ${statement}\n  ${reason}`).join('\n')}
Check every index you want to recommend with check_index, exactly as you write it in the report. Leave out an index that does not help, also as an option, and look for another cause if none is left. To explain why an index was rejected, name its columns in words, do not write its CREATE INDEX. Then write the whole report again.`;
// then the report is accepted with a warning: the rest of it may still be right
const MAX_INDEX_NUDGES = 2;

export interface ToolCallRecord {
  step: number;
  name: string;
  input: unknown;
  error?: string;
  verdict?: string; // of check_index
}

export interface AgentResult {
  provider: string;
  model: string;
  report?: string;
  finished: boolean; // ended with a final report backed by at least one query plan
  stopReason: string; // the model's last stop reason, "no_plan", "max_steps" or "error"
  steps: number;
  toolCalls: ToolCallRecord[];
  emptyReplies: { step: number; raw: unknown }[]; // raw server replies, to see why
  rejectedReports: number; // sent back to the model: no query plan or an unconfirmed index
  unconfirmedIndexes: UnconfirmedIndex[]; // in the last report
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  durationMs: number;
  error?: string; // the run itself failed, e.g. the model API
}

// what happens during a run, as it happens: `pnpm dev --json` prints these for the web interface
export type AgentEvent =
  | { type: 'tool_start'; step: number; name: string; input: unknown }
  | { type: 'tool_end'; step: number; name: string; output: string; isError: boolean }
  | { type: 'report_rejected'; reason: 'no_plan' | 'unconfirmed_index' };

// trace: db-diagnostic-agent (agent) → step N → the model's generation + tools
export function runAgent(
  query: string,
  provider: LLMProvider,
  options: { tags?: string[]; onEvent?: (event: AgentEvent) => void } = {},
): Promise<AgentResult> {
  return propagateAttributes({ tags: [provider.name, ...(options.tags ?? [])] }, () =>
    startActiveObservation(
      'db-diagnostic-agent',
      async (agent) => {
        if (captureContent) agent.update({ input: query });
        console.log(`🤖 ${provider.name}: ${provider.model}`);

        const started = performance.now();
        const result: AgentResult = {
          provider: provider.name,
          model: provider.model,
          finished: false,
          stopReason: 'max_steps',
          steps: 0,
          toolCalls: [],
          emptyReplies: [],
          rejectedReports: 0,
          unconfirmedIndexes: [],
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 0,
        };

        try {
          const chat = provider.startChat({ system: SYSTEM_PROMPT, tools: toolSpecs });
          let input: TurnInput = { userText: query };
          const indexRule = new IndexRule();
          let noPlanNudges = 0;
          let indexNudges = 0;

          while (result.steps < config.MAX_STEPS) {
            const step = ++result.steps;
            const turn = await startActiveObservation(`step ${step}`, async () => {
              const turn = await chat.send(input);
              if (turn.toolCalls.length > 0) {
                input = {
                  toolResults: await runTools(
                    turn.toolCalls,
                    step,
                    result,
                    indexRule,
                    options.onEvent,
                  ),
                };
              }
              return turn;
            });

            result.inputTokens += turn.usage.inputTokens;
            result.outputTokens += turn.usage.outputTokens;
            result.costUsd =
              result.costUsd === undefined || turn.usage.costUsd === undefined
                ? undefined
                : result.costUsd + turn.usage.costUsd;

            if (turn.toolCalls.length === 0) {
              if (!turn.text) {
                result.emptyReplies.push({ step: result.steps, raw: turn.raw });
                console.log(`\n⚠️ empty reply (${turn.stopReason}): ${JSON.stringify(turn.raw)}`);
                if (result.emptyReplies.length === 1 && result.steps < config.MAX_STEPS) {
                  input = { userText: EMPTY_REPLY_NUDGE };
                  continue;
                }
              }
              const hasPlan = result.toolCalls.some((c) => c.name === 'run_explain' && !c.error);
              // a rejected report is kept too: it is all there is if the run ends without a better one
              result.report = turn.text || result.report;
              if (turn.text && !hasPlan) {
                result.rejectedReports++;
                if (noPlanNudges < MAX_NO_PLAN_NUDGES && result.steps < config.MAX_STEPS) {
                  noPlanNudges++;
                  console.log('\n⚠️ report without a query plan: asking for run_explain');
                  options.onEvent?.({ type: 'report_rejected', reason: 'no_plan' });
                  input = { userText: NO_PLAN_NUDGE };
                  continue;
                }
              }
              if (turn.text && hasPlan) {
                result.unconfirmedIndexes = indexRule.unconfirmed(turn.text);
                if (
                  result.unconfirmedIndexes.length > 0 &&
                  indexNudges < MAX_INDEX_NUDGES &&
                  result.steps < config.MAX_STEPS
                ) {
                  indexNudges++;
                  result.rejectedReports++;
                  console.log('\n⚠️ report with an unconfirmed index: asking for check_index');
                  options.onEvent?.({ type: 'report_rejected', reason: 'unconfirmed_index' });
                  input = { userText: unconfirmedIndexNudge(result.unconfirmedIndexes) };
                  continue;
                }
              }
              result.stopReason = turn.text && !hasPlan ? 'no_plan' : turn.stopReason;
              result.finished = Boolean(turn.text) && hasPlan;
              if (result.finished) {
                console.log(`\n=== Final report ===\n\n${turn.text}`);
                for (const { statement, reason } of result.unconfirmedIndexes) {
                  console.log(`\n⚠️ check_index did not confirm: ${statement}\n   ${reason}`);
                }
              }
              break;
            }
          }
          if (!result.finished) {
            console.log(`\n⚠️ no final report (${result.stopReason})`);
            if (result.report) {
              console.log(`\n=== ${draftTitle(result)} ===\n\n${result.report}`);
            }
          }
        } catch (err) {
          console.error('❌ agent failed:', err);
          result.error = (err as Error).message;
          result.stopReason = 'error';
        }

        result.durationMs = Math.round(performance.now() - started);
        agent.update({
          metadata: {
            provider: result.provider,
            model: result.model,
            maxSteps: config.MAX_STEPS,
            steps: result.steps,
            stopReason: result.stopReason,
            emptyReplies: result.emptyReplies.length,
            rejectedReports: result.rejectedReports,
            unconfirmedIndexes: result.unconfirmedIndexes.length,
          },
          ...(captureContent && result.report ? { output: result.report } : {}),
          ...(result.error
            ? { level: 'ERROR', statusMessage: result.error }
            : result.finished
              ? {}
              : { level: 'WARNING', statusMessage: `no final report (${result.stopReason})` }),
        });
        return result;
      },
      { asType: 'agent' },
    ),
  );
}

export function draftTitle(result: AgentResult): string {
  return result.unconfirmedIndexes.length > 0
    ? 'Draft, sent back because of an unconfirmed index'
    : 'Draft, not backed by a query plan';
}

async function runTools(
  calls: ToolCall[],
  step: number,
  result: AgentResult,
  indexRule: IndexRule,
  onEvent?: (event: AgentEvent) => void,
): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  for (const call of calls) {
    console.log(`\n🔧 Calling tool: ${call.name}(${JSON.stringify(call.input)})`);
    onEvent?.({ type: 'tool_start', step, name: call.name, input: call.input });
    const toolResult = await runTool(call);
    onEvent?.({
      type: 'tool_end',
      step,
      name: call.name,
      output: toolResult.content,
      isError: toolResult.isError,
    });
    indexRule.record(call, toolResult);
    const verdict = call.name === 'check_index' ? checkVerdict(toolResult.content) : undefined;
    if (verdict) console.log(`   ${verdict}`);
    result.toolCalls.push({
      step,
      name: call.name,
      input: call.input,
      ...(toolResult.isError ? { error: toolResult.content } : {}),
      ...(verdict ? { verdict } : {}),
    });
    results.push(toolResult);
  }
  return results;
}

function runTool(call: ToolCall): Promise<ToolResult> {
  return startActiveObservation(
    call.name,
    async (tool): Promise<ToolResult> => {
      if (captureContent) tool.update({ input: call.input });
      try {
        if (call.inputError) throw new Error(`invalid tool input: ${call.inputError}`);
        const content = await executeTool(call.name, call.input);
        if (captureContent) tool.update({ output: content });
        return { id: call.id, content, isError: false };
      } catch (err) {
        const message = (err as Error).message;
        // one line: pnpm tool runs the same call and prints the whole error
        const { code, detail, hint } = err as { code?: string; detail?: string; hint?: string };
        const extra = [code, detail, hint].filter(Boolean).join(' · ');
        console.error(`❌ ${call.name} failed: ${message}${extra ? ` (${extra})` : ''}`);
        tool.update({ level: 'ERROR', statusMessage: message });
        return { id: call.id, content: `Error: ${message}`, isError: true };
      }
    },
    { asType: 'tool' },
  );
}
