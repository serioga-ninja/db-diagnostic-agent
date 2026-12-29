import { z } from 'zod';
import { checkIndex, getTableSchema, runExplainAnalyze } from './db.js';
import type { ToolSpec } from './llm/provider.js';
import { readProjectFile, searchCodebase } from './codeSearch.js';

interface Tool<TInput = any> {
  name: string;
  description: string;
  schema: z.ZodType<TInput>;
  execute: (input: TInput) => Promise<string>;
}

// helper just for type inference at call sites — no runtime behavior
function defineTool<TInput>(tool: Tool<TInput>): Tool<TInput> {
  return tool;
}

const querySchemaTool = defineTool({
  name: 'query_schema',
  description:
    'Get the schema of a database table: columns, existing indexes, and foreign keys. Use this first to understand table structure before analyzing a slow query.',
  schema: z.object({
    tableName: z.string().describe('Name of the table to inspect'),
  }),
  execute: async (input) => {
    const result = await getTableSchema(input.tableName);
    return JSON.stringify(result, null, 2);
  },
});

const runExplainTool = defineTool({
  name: 'run_explain',
  description:
    'Run EXPLAIN ANALYZE on a SELECT query to see the actual query plan, execution time, and whether indexes are used. Pass the SELECT itself, the tool adds EXPLAIN ANALYZE. Only SELECT statements, also WITH ... SELECT, are allowed.',
  schema: z.object({
    sql: z.string().describe('The SELECT query to analyze'),
  }),
  execute: async (input) => {
    const { plan, explainStripped } = await runExplainAnalyze(input.sql);
    const note = explainStripped
      ? 'Note: your EXPLAIN and its options were dropped, the plan below is from EXPLAIN (ANALYZE, FORMAT JSON). Pass only the SELECT.\n\n'
      : '';
    return note + parallelRowsNote(plan) + JSON.stringify(plan, null, 2);
  },
});

interface PlanNode {
  'Node Type': string;
  'Parallel Aware'?: boolean;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

// In a parallel plan EXPLAIN shows rows per process. Models read them as totals and then see
// duplicates where there are none, so the totals are spelled out.
export function parallelRowsNote(plan: unknown): string {
  const totals: string[] = [];
  const visit = (node: PlanNode) => {
    const rows = node['Actual Rows'] ?? 0;
    const loops = node['Actual Loops'] ?? 0;
    // a node that is not parallel aware runs in full in every process: a sum would count rows twice
    if (node['Parallel Aware'] && node['Relation Name'] && loops > 1) {
      totals.push(
        `- ${node['Node Type']} on ${node['Relation Name']}: ${rows} rows x ${loops} processes = about ${Math.round(rows * loops)} rows`,
      );
    }
    node.Plans?.forEach(visit);
  };
  (plan as { Plan: PlanNode }[]).forEach((entry) => visit(entry.Plan));
  if (totals.length === 0) return '';

  return (
    'Note: this plan is parallel. Below a Gather node, "Actual Rows", "Plan Rows" and "Rows Removed by Filter" are per process, not totals. ' +
    `Totals of the parallel scans:\n${totals.join('\n')}\n\n`
  );
}

const checkIndexTool = defineTool({
  name: 'check_index',
  description:
    'Check whether Postgres would use an index you want to recommend, without creating it. Compares the estimated plan of the query with and without the index. Works for B-tree, hash and BRIN indexes, not for GIN or GiST. If the recommendation also changes the query, pass the changed query.',
  schema: z.object({
    sql: z.string().describe('The SELECT query the index is for'),
    createIndex: z.string().describe('One full CREATE INDEX statement'),
  }),
  execute: async (input) => {
    const check = await checkIndex(input.sql, input.createIndex);
    const { costBefore, costAfter, planAfter } = check;
    return [
      `Verdict: ${indexVerdict(check)}`,
      `Estimated cost: ${costBefore} without the index, ${costAfter} with it (${costChange(check)}; planner units, not milliseconds).`,
      ...whereCostGoes(check),
      `Plan with the index:\n${planAfter}`,
    ].join('\n\n');
  },
});

type IndexCheck = Awaited<ReturnType<typeof checkIndex>>;

// every verdict in favour of an index starts with this: IndexRule accepts those
export const HELPS = 'the index HELPS';

// Below this an index is a side improvement. In our cases the right index cut the estimate by 69%
// or more, and the ones that missed the cause by 1-6%.
const SLIGHT_COST_DROP = 0.2;

const costDrop = ({ costBefore, costAfter }: IndexCheck) => 1 - costAfter / costBefore;

function costChange(check: IndexCheck): string {
  const percent = Math.abs(costDrop(check) * 100);
  if (percent < 0.1) return 'no change';
  // one decimal, but never "100% lower"
  const rounded = Math.min(Math.round(percent * 10) / 10, costDrop(check) > 0 ? 99.9 : Infinity);
  return `${rounded}% ${costDrop(check) > 0 ? 'lower' : 'higher'}`;
}

function indexVerdict(check: IndexCheck): string {
  const { used, cheaper, existingCopy } = check;
  if (existingCopy) {
    return `the index DOES NOT HELP: the table already has the same index, ${existingCopy}. Look for another cause.`;
  }
  if (cheaper && costDrop(check) < SLIGHT_COST_DROP) {
    return `${HELPS} ONLY SLIGHTLY: the estimated cost is just ${costChange(check)}, so it does not remove the main cause. Do not make it the main recommendation. See what the plan with the index still spends its cost on, and recommend a fix for that first, e.g. a change of the query. This index can be at most a minor extra.`;
  }
  if (used && cheaper) return `${HELPS}: the planner uses it and the plan is cheaper.`;
  if (cheaper) {
    return `${HELPS} although the plan does not read it, e.g. a unique index that lets the planner drop a join. A unique index can only be created if the column has no duplicates: say so in the report.`;
  }
  if (used) {
    return 'the index DOES NOT HELP: the planner can use it, but the plan is not cheaper. It may repeat an existing index.';
  }
  return 'the index DOES NOT HELP: the planner does not use it. Compare it with the query: column order, DESC and NULLS FIRST/LAST, a partial-index predicate the query does not contain, an expression that differs from the one in the query. Do not recommend it as is.';
}

// below this share the cost is in joins, sorts or many tables, and naming one would mislead
const MAIN_TABLE_SHARE = 0.4;

// a longer list is no advice: an index on that many columns is nearly a copy of the table
const MAX_LISTED_COLUMNS = 8;

// Models tend to try one index after another on the same table, or to leave out a column the query
// needs. When an index is not the fix, say where the cost is and what the index lacks.
function whereCostGoes(check: IndexCheck): string[] {
  const { cheaper, indexTable, mostExpensive, columnsNeeded, columnsMissing } = check;
  if (cheaper && costDrop(check) >= SLIGHT_COST_DROP) return [];
  if (!mostExpensive || mostExpensive.share < MAIN_TABLE_SHARE) return [];

  const { table, share } = mostExpensive;
  const fact = `Where the cost is: about ${Math.round(share * 100)}% of the plan is reading ${table}`;
  const list = (columns: string[] | undefined) =>
    columns && columns.length > 0 && columns.length <= MAX_LISTED_COLUMNS
      ? columns.join(', ')
      : undefined;

  if (table !== indexTable) {
    const needed = list(columnsNeeded);
    return [
      `${fact}, but this index is on ${indexTable}. Another index on ${indexTable} is unlikely to be the fix: check one on ${table}, e.g. one that has every column the query reads from it${needed ? ` (${needed})` : ''}, or change the query so that it reads less of it.`,
    ];
  }
  const missing = list(columnsMissing);
  return [
    missing
      ? `${fact}, the table of this index. The query also reads columns from it that the index does not have: ${missing}. For each of those Postgres must visit the table row. Check the index again with them added, or change the query so that it reads less of that table.`
      : `${fact}, the table of this index. Compare the index with how the plan reads that table, or change the query so that it reads less of it.`,
  ];
}

const searchCodebaseTool = defineTool({
  name: 'search_codebase',
  description:
    'Search the codebase for a text pattern (e.g. a table name, function name, or query fragment) to find where a query is triggered from in application code.',
  schema: z.object({
    pattern: z.string().describe('Text or regex pattern to search for'),
  }),
  execute: async (input) => {
    return await searchCodebase(input.pattern);
  },
});

const readFileTool = defineTool({
  name: 'read_file',
  description:
    'Read the full contents of a source file in the analyzed codebase, to see complete context around a query found via search_codebase (e.g. when a query spans multiple lines or you need to see the full function). Only .ts, .js, .tsx and .jsx files inside the codebase can be read.',
  schema: z.object({
    filePath: z
      .string()
      .describe('Path to the file relative to the codebase root, as returned by search_codebase'),
  }),
  execute: async (input) => {
    return await readProjectFile(input.filePath);
  },
});

// this is the ONLY place you touch to add a new tool
export const tools: Tool[] = [
  querySchemaTool,
  runExplainTool,
  checkIndexTool,
  searchCodebaseTool,
  readFileTool,
];

// provider-neutral: each LLM provider maps these to its own tool format
export const toolSpecs: ToolSpec[] = tools.map((tool) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
}));

export async function executeTool(name: string, rawInput: unknown): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new Error(`Unknown tool: ${name}`);
  }
  const input = tool.schema.parse(rawInput); // validates AND gives typed input
  return tool.execute(input);
}
