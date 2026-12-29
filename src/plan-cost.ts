// Which table an estimated plan (EXPLAIN without ANALYZE) spends most of its cost on, and which of
// its columns the query needs. Used to point a model at the right index when it keeps checking
// wrong ones.
interface CostNode {
  'Node Type': string;
  'Parent Relationship'?: string;
  'Relation Name'?: string;
  Alias?: string;
  'Total Cost': number;
  Plans?: CostNode[];
}

export interface TableCost {
  table: string;
  share: number; // of the cost of the whole plan, 0..1
}

export function mostExpensiveTable(plan: unknown): TableCost | undefined {
  const root = (plan as { Plan: CostNode }[]).at(0)?.Plan;
  // The cost of a subquery that runs once per row is hidden in the node that runs it, and the plan
  // does not say how many runs it counted. No answer is better than blaming the wrong table.
  if (!root || !root['Total Cost'] || hasSubPlan(root)) return undefined;

  const costs = new Map<string, number>();
  collect(root, 1, costs);
  const [top] = [...costs].sort(([, a], [, b]) => b - a);
  return top && { table: top[0], share: Math.min(top[1] / root['Total Cost'], 1) };
}

// "scale" turns the cost a node shows for one full run into what the whole plan pays for it
function collect(node: CostNode, scale: number, costs: Map<string, number>): void {
  const children = node.Plans ?? [];
  const total = node['Total Cost'];
  const childrenTotal = children.reduce((sum, child) => sum + child['Total Cost'], 0);
  const table = node['Relation Name'];
  if (table) {
    const own = Math.max(total - childrenTotal, 0) * scale;
    costs.set(table, (costs.get(table) ?? 0) + own);
  }

  const [outer, inner] = children;
  if (node['Node Type'] === 'Nested Loop' && children.length === 2 && outer && inner) {
    const outerCost = Math.min(outer['Total Cost'], total);
    collect(outer, scale * ratio(outerCost, outer['Total Cost']), costs);
    // the inner side runs once per outer row: everything beyond the outer side is paid for that
    collect(inner, scale * ratio(total - outerCost, inner['Total Cost']), costs);
    return;
  }
  // a LIMIT or a merge join can stop early and pay for only a part of its children
  const paid = childrenTotal > total ? total / childrenTotal : 1;
  // the heap scan is on the table, the bitmap index scan below it has only the index name
  for (const child of children) {
    if (table && !child['Relation Name'] && child['Node Type'].startsWith('Bitmap')) {
      costs.set(table, (costs.get(table) ?? 0) + child['Total Cost'] * scale * paid);
    } else {
      collect(child, scale * paid, costs);
    }
  }
}

// Which of the table's columns the query needs, from a plan made with VERBOSE, which writes every
// column as alias.column. "columns" are SQL identifiers, quoted where needed. Undefined if the
// plan does not tell.
export function columnsRead(plan: unknown, table: string, columns: string[]): string[] | undefined {
  const root = (plan as { Plan: CostNode }[]).at(0)?.Plan;
  if (!root) return undefined;

  const aliases = new Set<string>();
  const texts: string[] = [];
  let scans = 0;
  const visit = (node: CostNode) => {
    const isScan = node['Relation Name'] === table;
    if (node['Relation Name']) scans++;
    if (isScan && node.Alias) aliases.add(node.Alias);
    for (const [key, value] of Object.entries(node)) {
      // a scan may hand over whole rows because that is cheaper: only the nodes above it show
      // what is really needed
      if (key === 'Plans' || (key === 'Output' && isScan && node !== root)) continue;
      if (typeof value === 'string') texts.push(value);
      if (Array.isArray(value)) texts.push(...value.filter((v) => typeof v === 'string'));
    }
    node.Plans?.forEach(visit);
  };
  visit(root);

  // with a self-join it is not clear which side the index is for
  const [alias] = aliases;
  if (aliases.size !== 1 || !alias) return undefined;
  const prefix = /^[a-z_][a-z0-9_$]*$/.test(alias)
    ? `${alias}.`
    : `"${alias.replaceAll('"', '""')}".`;
  if (texts.some((text) => mentions(text, `${prefix}*`))) return undefined;
  // Postgres leaves the alias out of parts of a plan that reads one table only
  return columns.filter((column) =>
    texts.some(
      (text) => mentions(text, prefix + column) || (scans === 1 && mentions(text, column)),
    ),
  );
}

// as a whole name: "p.id" is not in "p.id_old", "xp.id" or "s.p.id"
export function mentions(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const before = text[at - 1] ?? ' ';
    const after = text[at + name.length] ?? ' ';
    if (!/[\w$".]/.test(before) && !/[\w$"(]/.test(after)) return true;
  }
  return false;
}

function hasSubPlan(node: CostNode): boolean {
  return (
    node['Parent Relationship'] === 'SubPlan' || (node.Plans?.some((n) => hasSubPlan(n)) ?? false)
  );
}

const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : 0);
