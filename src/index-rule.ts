// The rule: a report may recommend an index only if check_index confirmed it. The prompt asks for
// the check too, but models skip it or recommend the index against the verdict.
import { NO_HYPOPG } from './db.js';
import { HELPS } from './tools.js';
import type { ToolCall, ToolResult } from './llm/provider.js';

// HypoPG cannot plan these, so the rule does not ask for them
const UNCHECKABLE_METHODS = ['gin', 'gist', 'spgist'];

export interface UnconfirmedIndex {
  statement: string;
  reason: string;
}

interface IndexStatement {
  statement: string;
  name?: string;
  method: string;
  key: string; // the same for two ways of writing the same index, whatever its name
}

export class IndexRule {
  private readonly verdicts = new Map<string, string>();
  private schemas = '';
  private canCheck = true;

  record(call: ToolCall, result: ToolResult): void {
    if (call.name === 'query_schema') this.schemas += result.content;
    if (call.name !== 'check_index') return;
    if (result.content.includes(NO_HYPOPG)) this.canCheck = false;

    const { createIndex } = call.input as { createIndex?: unknown };
    const checked = typeof createIndex === 'string' ? findIndexes(createIndex)[0] : undefined;
    // an index that helped once stays confirmed, e.g. when it is checked again with another query
    if (!checked || this.verdicts.get(checked.key)?.startsWith(HELPS)) return;
    this.verdicts.set(checked.key, checkVerdict(result.content) ?? result.content);
  }

  unconfirmed(report: string): UnconfirmedIndex[] {
    if (!this.canCheck) return [];
    const found = new Map<string, UnconfirmedIndex>();
    for (const { statement, name, method, key } of findIndexes(report)) {
      if (UNCHECKABLE_METHODS.includes(method)) continue;
      // reports also quote the definitions of indexes the table already has
      if (name && this.schemas.includes(`INDEX ${name} ON `)) continue;
      const verdict = this.verdicts.get(key);
      if (verdict?.startsWith(HELPS)) continue;
      found.set(key, { statement, reason: verdict ?? 'not checked' });
    }
    return [...found.values()];
  }
}

export function checkVerdict(toolOutput: string): string | undefined {
  return /^Verdict: (.*)$/m.exec(toolOutput)?.[1];
}

const HEAD =
  /^create\s+(?<unique>unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(?:(?!on\s)(?<name>"[^"]+"|[^\s"(]+)\s+)?on\s+(?:only\s+)?(?<table>[\w."]+)\s*(?:using\s+(?<method>\w+)\s*)?(?=\()/i;

// Only full statements count, not prose such as "the CREATE INDEX above".
function findIndexes(text: string): IndexStatement[] {
  const sql = text.replace(/--.*$/gm, '');
  return [...sql.matchAll(/create\s+(?:unique\s+)?index\b/gi)].flatMap(({ index }) => {
    const source = sql.slice(index);
    const head = HEAD.exec(source);
    if (!head?.groups) return [];
    const columns = parenthesized(source, head[0].length);
    if (!columns) return [];

    let end = head[0].length + columns.length;
    let include = '';
    const includeWord = /^\s*include\s*(?=\()/i.exec(source.slice(end));
    if (includeWord) {
      end += includeWord[0].length;
      include = parenthesized(source, end) ?? '';
      end += include.length;
    }
    // up to the end of the statement, of the code block or of the paragraph
    const where = /^\s*where\s+((?:(?!\n\s*\n)[^;`])+)/i.exec(source.slice(end));
    end += where?.[0].length ?? 0;

    const { unique, name, table = '', method = 'btree' } = head.groups;
    return [
      {
        statement: source.slice(0, end).replace(/\s+/g, ' ').trim(),
        ...(name ? { name } : {}),
        method: method.toLowerCase(),
        key: [unique ? 'unique' : '', table, method, columns, include, predicate(where?.[1] ?? '')]
          .map(normalize)
          .join('|'),
      },
    ];
  });
}

function parenthesized(text: string, start: number): string | undefined {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "'") quoted = !quoted;
    if (quoted) continue;
    if (text[i] === '(') depth++;
    if (text[i] === ')' && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

function predicate(where: string): string {
  const text = where.trim();
  const inner = parenthesized(text, 0) === text ? text.slice(1, -1) : text;
  return inner
    .replace(/([\w.]+)\s*=\s*false\b/gi, 'not $1')
    .replace(/([\w.]+)\s*=\s*true\b/gi, '$1');
}

function normalize(sql: string): string {
  return sql
    .toLowerCase()
    .replace(/"|\bpublic\.|\basc\b/g, '')
    .replace(/\s+/g, '');
}
