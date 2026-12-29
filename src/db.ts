import { Pool, type PoolClient, type QueryConfig } from 'pg';
import { columnsRead, mentions, mostExpensiveTable } from './plan-cost.js';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // idle connections would otherwise keep a finished process (pnpm tool, pnpm dev) alive for 10s
  allowExitOnIdle: true,
});

export async function getTableSchema(tableName: string) {
  const columns = await pool.query(
    `SELECT column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_name = $1`,
    [tableName],
  );

  const indexes = await pool.query(
    `SELECT indexname, indexdef
     FROM pg_indexes
     WHERE tablename = $1`,
    [tableName],
  );

  // pg_constraint, not information_schema: the latter hides the constraints of tables the role
  // can only SELECT from, so a read-only role would see no foreign keys at all
  const foreignKeys = await pool.query(
    `SELECT
       con.conname AS constraint_name, col.attname AS column_name,
       ref.relname AS foreign_table_name, ref_col.attname AS foreign_column_name
     FROM pg_constraint con
     JOIN pg_class rel ON rel.oid = con.conrelid
     JOIN pg_class ref ON ref.oid = con.confrelid
     CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS key(col, ref_col, ord)
     JOIN pg_attribute col ON col.attrelid = con.conrelid AND col.attnum = key.col
     JOIN pg_attribute ref_col ON ref_col.attrelid = con.confrelid AND ref_col.attnum = key.ref_col
     WHERE con.contype = 'f' AND rel.relname = $1
     ORDER BY con.conname, key.ord`,
    [tableName],
  );

  return {
    columns: columns.rows,
    indexes: indexes.rows,
    foreignKeys: foreignKeys.rows,
  };
}

// EXPLAIN, EXPLAIN ANALYZE VERBOSE, EXPLAIN (ANALYZE, BUFFERS)...
const EXPLAIN_PREFIX = /^\s*explain\b\s*(\([^)]*\)|((analyze|verbose)\b\s*)*)\s*/i;

export const NO_HYPOPG =
  'The HypoPG extension is not installed in this database, so indexes cannot be checked. ' +
  'Do not call check_index again, and say in the report that the index was not checked. ' +
  '(To install: add the hypopg package to the Postgres server, then run ' +
  'CREATE EXTENSION hypopg as a superuser in this database.)';

// a cheaper plan by less than this is noise, e.g. a copy of an index that already exists
const MIN_COST_DROP = 0.01;

// safety: these tools should never mutate data
function toSelect(input: string): string {
  // models often pass the whole EXPLAIN statement: keep the query, the options are ours
  const sql = input.replace(EXPLAIN_PREFIX, '');

  // a WITH can also hide a DELETE or an UPDATE: the read-only transaction stops those
  if (!/^\s*(select|with)\b/i.test(sql)) {
    throw new Error('Only SELECT queries (also WITH ... SELECT) are allowed for EXPLAIN ANALYZE');
  }

  return sql;
}

// The extended protocol accepts one statement only, so "select 1; drop table x" fails in Postgres
// itself. Looking for ";" here would also reject the harmless one inside a string.
// (@types/pg does not know queryMode yet.)
function singleStatement(text: string): QueryConfig & { queryMode: 'extended' } {
  return { text, queryMode: 'extended' };
}

async function inReadOnlyTransaction<T>(
  run: (client: PoolClient) => Promise<T>,
  { closeConnection = false } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '300s'");
    return await run(client);
  } finally {
    await client.query('ROLLBACK').catch((e) => console.error(e));
    client.release(closeConnection);
  }
}

export async function runExplainAnalyze(input: string) {
  const sql = toSelect(input);

  const plan = await inReadOnlyTransaction(async (client) => {
    const res = await client.query<{ 'QUERY PLAN': unknown }>(
      singleStatement(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`),
    );
    return res.rows.at(0)?.['QUERY PLAN'];
  });
  if (!plan) throw new Error('Postgres returned no query plan.');

  return { plan, explainStripped: sql !== input };
}

// Postgres itself turns "x = false" into "NOT x", in queries and in the predicates of real indexes.
// HypoPG keeps the predicate as written, so without this it never matches the query's.
export function simplifyBooleans(predicate: string): string {
  return predicate
    .replace(/([\w."]+)\s*=\s*false\b/gi, 'NOT $1')
    .replace(/([\w."]+)\s*=\s*true\b/gi, '$1');
}

// Plans the query with and without an index that is never built (HypoPG). Only the planner
// sees it, so this compares estimated costs, not run times.
export async function checkIndex(input: string, createIndex: string) {
  const sql = toSelect(input);

  const ddl = createIndex
    .trim()
    .replace(/;$/, '')
    .replace(/\bwhere\b[\s\S]*$/i, simplifyBooleans);
  // HypoPG skips other statements with a mere warning
  if (!/^create\s+(unique\s+)?index\b/i.test(ddl)) {
    throw new Error('createIndex must be a CREATE INDEX statement.');
  }
  if (ddl.includes(';')) {
    throw new Error('Check one index at a time: createIndex must be a single statement.');
  }

  // a hypothetical index lives as long as the connection, ROLLBACK does not remove it
  const options = { closeConnection: true };
  return inReadOnlyTransaction(async (client) => {
    const extension = await client.query<{ schema: string }>(
      "SELECT extnamespace::regnamespace::text AS schema FROM pg_extension WHERE extname = 'hypopg'",
    );
    const schema = extension.rows.at(0)?.schema;
    if (!schema) throw new Error(NO_HYPOPG);

    const explain = async () => {
      const res = await client.query<{ 'QUERY PLAN': string }>(singleStatement(`EXPLAIN ${sql}`));
      const plan = res.rows.map((row) => row['QUERY PLAN']).join('\n');
      return { plan, cost: Number(/cost=[\d.]+\.\.([\d.]+)/.exec(plan)?.[1]) };
    };

    const before = await explain();
    const created = await client.query<{ indexrelid: number; indexname: string }>(
      `SELECT indexrelid, indexname FROM ${schema}.hypopg_create_index($1)`,
      [ddl],
    );
    const index = created.rows.at(0);
    if (!index) throw new Error('HypoPG did not accept the statement.');
    // HypoPG writes the definition the way Postgres does, only without a name
    const same = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE regexp_replace(indexdef, 'INDEX .+? ON ', 'INDEX ON ') = ${schema}.hypopg_get_indexdef($1)`,
      [index.indexrelid],
    );
    const after = await explain();
    const afterJson = await client.query<{ 'QUERY PLAN': unknown }>(
      singleStatement(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`),
    );
    const jsonPlan = afterJson.rows.at(0)?.['QUERY PLAN'];
    const mostExpensive = mostExpensiveTable(jsonPlan);
    const columnsNeeded =
      mostExpensive && (await neededColumns(client, jsonPlan, mostExpensive.table));
    const onTable = await client.query<{ relname: string; columns: string[]; indexdef: string }>(
      `SELECT c.relname, ${schema}.hypopg_get_indexdef(h.indexrelid) AS indexdef,
         ARRAY(SELECT quote_ident(a.attname) FROM pg_attribute a
               WHERE a.attrelid = h.indrelid AND a.attnum = ANY (h.indkey::int2[])) AS columns
       FROM ${schema}.hypopg() h JOIN pg_class c ON c.oid = h.indrelid
       WHERE h.indexrelid = $1`,
      [index.indexrelid],
    );

    const columnsInIndex = onTable.rows.at(0)?.columns ?? [];
    // HypoPG writes the names in its definitions without quotes
    const predicate = bareName(onTable.rows.at(0)?.indexdef.split(' WHERE ')[1] ?? '');

    return {
      used: after.plan.includes(index.indexname),
      cheaper: after.cost < before.cost * (1 - MIN_COST_DROP),
      costBefore: before.cost,
      costAfter: after.cost,
      planAfter: after.plan,
      indexTable: onTable.rows.at(0)?.relname,
      mostExpensive,
      columnsNeeded,
      // a column in the predicate of a partial index counts as covered
      columnsMissing: columnsNeeded?.filter(
        (column) => !columnsInIndex.includes(column) && !mentions(predicate, bareName(column)),
      ),
      existingCopy: same.rows.at(0)?.indexname,
    };
  }, options);
}

const bareName = (sql: string) => sql.replaceAll('"', '');

// as SQL identifiers, the way the plan and the index definition write them
async function neededColumns(client: PoolClient, plan: unknown, table: string) {
  const columns = await client.query<{ name: string }>(
    `SELECT DISTINCT quote_ident(a.attname) AS name
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'm') AND a.attnum > 0 AND NOT a.attisdropped`,
    [table],
  );
  return columnsRead(
    plan,
    table,
    columns.rows.map((row) => row.name),
  );
}
