import { MySqlColumnType as T, type MySqlResultColumnDefinition as Field } from 'mysql-protocol';
import { indexOf, type Context, type Expr, type Row, type Scalar, type Table } from './model.js';
import { evaluate, key, numeric, resolve } from './expressions.js';

const numericTypes = new Set([
  T.Tiny,
  T.Short,
  T.Int24,
  T.Long,
  T.LongLong,
  T.Double,
  T.Float,
  T.NewDecimal,
  T.Year,
]);
const lookups = new WeakMap<Table, Map<number, Map<string, Row[]>>>();
function encoded(value: Scalar, numbers: boolean) {
  return numbers ? numeric(value).toFixed() : key([value]);
}
function lookup(t: Table, i: number, numbers: boolean, value: Scalar) {
  let byColumn = lookups.get(t);
  if (!byColumn) {
    byColumn = new Map();
    lookups.set(t, byColumn);
  }
  let index = byColumn.get(i);
  if (!index) {
    index = new Map();
    for (const row of t.rows) {
      if (row[i] === null) continue;
      const k = encoded(row[i], numbers),
        bucket = index.get(k);
      if (bucket) bucket.push(row);
      else index.set(k, [row]);
    }
    byColumn.set(i, index);
  }
  return index.get(encoded(value, numbers)) ?? [];
}
export function access(
  ctx: Context,
  t: Table,
  fields: Field[],
  expr?: Expr,
): { name: string; type: string; rows: Row[] } | undefined {
  if (!expr || expr.kind !== 'call') return;
  if (expr.name === 'and' || expr.name === '&&')
    return access(ctx, t, fields, expr.args[0]) ?? access(ctx, t, fields, expr.args[1]);
  if (expr.name !== '=') return;
  const [a, b] = expr.args;
  const column = a.kind === 'field' ? a : b,
    value = column === a ? b : a;
  if (column.kind !== 'field' || !['parameter', 'literal', 'decimal'].includes(value.kind)) return;
  const i = resolve(fields, column.name, column.table);
  if (i < 0) return;
  const index = t.keys.find((k) => indexOf(t.columns, k.columns[0]) === i);
  if (!index) return;
  const v = evaluate(ctx, value);
  const numbers = numericTypes.has(fields[i].type!);
  // Mixed-type comparisons use MySQL coercion. Only choose a key when both encodings agree.
  if (v instanceof Uint8Array || fields[i].characterSet === 63 || (!numbers && typeof v !== 'string'))
    return;
  return {
    name: index.name,
    type: index.unique && index.columns.length === 1 ? 'const' : 'ref',
    rows: v === null ? [] : lookup(t, i, numbers, v),
  };
}
export function hashJoin(left: Field[], right: Field[], rows: Row[], on?: Expr, using?: number[][]) {
  let pair = using?.[0];
  if (!pair && on?.kind === 'call' && on.name === '=') {
    const [a, b] = on.args;
    if (a.kind !== 'field' || b.kind !== 'field') return;
    const fields = left.concat(right);
    let i = resolve(fields, a.name, a.table),
      j = resolve(fields, b.name, b.table);
    if (i > j) [i, j] = [j, i];
    if (i < 0 || i >= left.length || j < left.length) return;
    pair = [i, j - left.length];
  }
  if (!pair) return;
  const [i, j] = pair;
  const x = left[i],
    y = right[j];
  if (!x.type || !y.type || x.characterSet === 63 || y.characterSet === 63) return;
  const numbers = numericTypes.has(x.type);
  if (numbers !== numericTypes.has(y.type)) return;
  const map = new Map<string, number[]>();
  rows.forEach((row, n) => {
    if (row[j] === null) return;
    const k = encoded(row[j], numbers),
      bucket = map.get(k);
    if (bucket) bucket.push(n);
    else map.set(k, [n]);
  });
  return (row: Row) => (row[i] === null ? [] : (map.get(encoded(row[i], numbers)) ?? []));
}
