import { Exact, fail, unsupported, type Context, type Expr, type Scalar } from './model.js';
import { children, compare, evaluate, key, numeric, scaleOf, type Scope } from './expressions.js';
type Window = Extract<Expr, { kind: 'window' }>;
type Entry = { scope: Scope; order: Scalar[] };

function partition(ctx: Context, expr: Window, entries: Entry[]) {
  const { name, args } = expr.fn;
  const order = (a: Entry, b: Entry) => {
    for (const [i, o] of expr.order.entries()) {
      const cmp = compare(a.order[i], b.order[i]);
      if (cmp) return o.descending ? -cmp : cmp;
    }
    return 0;
  };
  entries.sort(order);
  let rank = 1,
    dense = 1,
    consumed = 0,
    count = 0,
    total = new Exact(0),
    best: Scalar = null;
  const scale = args.length ? (scaleOf(args[0], entries[0].scope.fields) ?? 0) : 0;
  function accumulate(until: number) {
    while (consumed < until) {
      const scope = entries[consumed++].scope;
      const v = args[0].kind === 'field' && args[0].name === '*' ? 1 : evaluate(ctx, args[0], scope);
      if (v === null) continue;
      count++;
      if (name === 'avg' || name === 'sum') total = total.plus(numeric(v));
      else if (best === null || compare(v, best) * (name === 'max' ? 1 : -1) > 0) best = v;
    }
    if (name === 'count') return count;
    if (!count) return null;
    if (name === 'sum') return total;
    if (name === 'avg') return total.div(count).toDecimalPlaces(Math.min(30, scale + 4));
    return best;
  }
  let peersEnd = 0;
  for (const [i, entry] of entries.entries()) {
    if (i === peersEnd) {
      if (i) {
        rank = i + 1;
        dense++;
      }
      peersEnd = i + 1;
      while (peersEnd < entries.length && !order(entry, entries[peersEnd])) peersEnd++;
    }
    const { scope } = entry;
    const end = expr.frame === 'all' ? entries.length : expr.frame === 'rows' ? i + 1 : peersEnd;
    let value: Scalar;
    switch (name) {
      case 'row_number':
        value = i + 1;
        break;
      case 'rank':
        value = rank;
        break;
      case 'dense_rank':
        value = dense;
        break;
      case 'percent_rank':
        value = entries.length === 1 ? 0 : (rank - 1) / (entries.length - 1);
        break;
      case 'cume_dist':
        value = peersEnd / entries.length;
        break;
      case 'lag':
      case 'lead': {
        const offset = args[1] ? Number(evaluate(ctx, args[1], scope)) : 1;
        if (!Number.isSafeInteger(offset) || offset < 0)
          fail('ER_WRONG_ARGUMENTS', 'Invalid window offset');
        const other = entries[i + (name === 'lag' ? -offset : offset)];
        value = other
          ? evaluate(ctx, args[0], other.scope)
          : args[2]
            ? evaluate(ctx, args[2], scope)
            : null;
        break;
      }
      case 'first_value':
      case 'last_value':
        value = evaluate(ctx, args[0], entries[name === 'first_value' ? 0 : end - 1].scope);
        break;
      default:
        value = accumulate(end);
    }
    (scope.windows ??= new Map()).set(expr, value);
  }
}
export function computeWindows(ctx: Context, scopes: Scope[], expressions: Expr[]) {
  function visit(expr: Expr) {
    if (expr.kind !== 'window') {
      children(expr).forEach(visit);
      return;
    }
    const { name, args, distinct } = expr.fn;
    if (distinct) unsupported('DISTINCT in window functions');
    const ranking = ['row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist'].includes(name);
    const offset = ['lag', 'lead'].includes(name);
    if (
      !ranking &&
      !offset &&
      !['sum', 'count', 'min', 'max', 'avg', 'first_value', 'last_value'].includes(name)
    )
      unsupported('window function ' + name);
    if (ranking ? args.length !== 0 : offset ? args.length < 1 || args.length > 3 : args.length !== 1)
      fail('ER_WRONG_ARGUMENTS', 'Invalid argument count for ' + name);
    const groups = new Map<string, Entry[]>();
    for (const scope of scopes) {
      const k = key(expr.partition.map((e) => evaluate(ctx, e, scope)));
      const row = { scope, order: expr.order.map((o) => evaluate(ctx, o.expr, scope)) };
      const group = groups.get(k);
      if (group) group.push(row);
      else groups.set(k, [row]);
    }
    for (const group of groups.values()) partition(ctx, expr, group);
  }
  expressions.forEach(visit);
}
