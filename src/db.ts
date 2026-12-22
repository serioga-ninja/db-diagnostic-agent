import { Pool } from 'pg';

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

export async function runExplainAnalyze(input: string) {
  // models often pass the whole EXPLAIN statement: keep the query, the options are ours
  const sql = input.replace(EXPLAIN_PREFIX, '');

  // safety: only allow SELECT for explain (this tool should never mutate data)
  if (!/^\s*select/i.test(sql)) {
    throw new Error('Only SELECT queries are allowed for EXPLAIN ANALYZE');
  }

  if (sql.includes(';')) {
    throw new Error('Do not use ";" sign in the query.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '300s'");
    const res = await client.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
    );
    return res.rows.at(0)?.['QUERY PLAN'];
  } finally {
    await client.query('ROLLBACK').catch(e => console.log(e));
    client.release();
  }
}
