# db-diagnostic-agent

An agent that finds out why a PostgreSQL query is slow. It reads the table schema, runs
`EXPLAIN ANALYZE`, checks index ideas with HypoPG, looks for the query in your code, and writes a
report with a specific fix.

## Setup

1. `pnpm install`
2. Copy `.env.example` to `.env` and fill it in. Use a read-only role in `DATABASE_URL`.

## Web interface

```
pnpm ui
```

Needs Python 3.10 or newer. The first run installs Streamlit into `.venv` in this folder, so it takes
a minute longer. There is nothing to activate.

The page opens at http://localhost:8501 and works only on this computer. To let colleagues on the
same network open it, start it with

```
pnpm ui --server.address 0.0.0.0
```

and give them `http://<your computer's address>:8501`. There is no login: anyone who opens the page
can read data through your `DATABASE_URL` role, see fragments of the code in `CODEBASE_ROOT` and
spend your API credits. Do this only on a network you trust, and stop it when you are done.

## Terminal

```
pnpm dev "why is this query slow? SELECT ..."
pnpm dev --model claude-haiku-5-5 --file query.sql
```
