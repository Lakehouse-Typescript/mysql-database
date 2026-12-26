import { MySqlColumnType as T, type MySqlResultColumnDefinition as Field } from 'mysql-protocol';
import {
  Exact,
  fail,
  lower,
  output,
  result,
  table,
  type Context,
  type Expr,
  type Filter,
  type Name,
  type ResultSet,
  type Row,
  type Scalar,
  type Select,
  type Value,
} from './model.js';
import {
  aggregate,
  compare,
  evaluate,
  key,
  qualifiedOnly,
  resolve,
  scaleOf,
  truth,
  validate,
  type Scope,
} from './expressions.js';
import { metadata, typeName } from './schema.js';
import { access, hashJoin } from './access.js';
import { computeWindows } from './windows.js';
import { Decimal } from 'decimal.js';

function info(ctx: Context, name: string) {
  const rows: Row[] = [];
  switch (lower(name)) {
    case 'schemata':
      return result(
        [...ctx.catalog.keys(), 'information_schema'].map((n) => [
          'def',
          n,
          'utf8mb4',
          'utf8mb4_0900_ai_ci',
        ]),
        ['CATALOG_NAME', 'SCHEMA_NAME', 'DEFAULT_CHARACTER_SET_NAME', 'DEFAULT_COLLATION_NAME'],
      );
    case 'tables':
      for (const [db, tables] of ctx.catalog)
        for (const t of tables.values())
          rows.push([
            'def',
            db,
            t.name,
            'BASE TABLE',
            'InnoDB',
            t.rows.length,
            t.columns.some((c) => c.auto) ? t.sequence.next : null,
            'utf8mb4_0900_ai_ci',
          ]);
      return result(rows, [
        'TABLE_CATALOG',
        'TABLE_SCHEMA',
        'TABLE_NAME',
        'TABLE_TYPE',
        'ENGINE',
        'TABLE_ROWS',
        'AUTO_INCREMENT',
        'TABLE_COLLATION',
      ]);
    case 'columns':
      for (const [db, tables] of ctx.catalog)
        for (const t of tables.values())
          for (const [i, c] of t.columns.entries()) {
            const k = t.keys.find((k) => k.columns.includes(c.name));
            rows.push([
              'def',
              db,
              t.name,
              c.name,
              i + 1,
              c.default ? output(evaluate(ctx, c.default)) : null,
              c.nullable ? 'YES' : 'NO',
              c.type,
              typeName(c),
              k?.name === 'PRIMARY' ? 'PRI' : k?.unique ? 'UNI' : k ? 'MUL' : '',
              c.auto ? 'auto_increment' : '',
              c.size ?? null,
              c.scale ?? null,
            ]);
          }
      return result(rows, [
        'TABLE_CATALOG',
        'TABLE_SCHEMA',
        'TABLE_NAME',
        'COLUMN_NAME',
        'ORDINAL_POSITION',
        'COLUMN_DEFAULT',
        'IS_NULLABLE',
        'DATA_TYPE',
        'COLUMN_TYPE',
        'COLUMN_KEY',
        'EXTRA',
        'CHARACTER_MAXIMUM_LENGTH',
        'NUMERIC_SCALE',
      ]);
    case 'statistics':
      for (const [db, tables] of ctx.catalog)
        for (const t of tables.values())
          for (const k of t.keys)
            for (const [i, c] of k.columns.entries())
              rows.push([db, t.name, Number(!k.unique), k.name, i + 1, c, 'BTREE']);
      return result(rows, [
        'TABLE_SCHEMA',
        'TABLE_NAME',
        'NON_UNIQUE',
        'INDEX_NAME',
        'SEQ_IN_INDEX',
        'COLUMN_NAME',
        'INDEX_TYPE',
      ]);
    default:
      return fail('ER_NO_SUCH_TABLE', 'Unknown information_schema table ' + name);
  }
}
function source(
  ctx: Context,
  name: Name,
  ctes: Map<string, ResultSet>,
  alias: string,
  where?: Expr,
): ResultSet {
  if (!name.database) {
    const cte = ctes.get(lower(name.table));
    if (cte) return cte;
    if (lower(name.table) === 'dual') return result([[]]);
  }
  const db = name.database ?? ctx.database;
  if (lower(db) === 'information_schema') return info(ctx, name.table);
  const t = table(ctx, name);
  const columns = metadata(t, db, alias);
  return { ...result(access(ctx, t, columns, where)?.rows ?? t.rows), columns };
}
export function infer(v: Value): T {
  if (v === null) return T.Null;
  if (typeof v === 'number') return Number.isSafeInteger(v) ? T.LongLong : T.Double;
  if (typeof v === 'bigint') return T.LongLong;
  if (v instanceof Uint8Array) return T.Blob;
  return T.VarString;
}
export function slice<T>(ctx: Context, filter: Filter, rows: T[]) {
  function amount(e: Expr) {
    const n = evaluate(ctx, e);
    if ((typeof n !== 'number' && typeof n !== 'bigint') || !Number.isInteger(Number(n)) || n < 0)
      fail('ER_WRONG_ARGUMENTS', 'Expected nonnegative integer for LIMIT');
    return Number(n);
  }
  const start = filter.offset ? amount(filter.offset) : 0;
  return filter.limit ? rows.slice(start, start + amount(filter.limit)) : rows;
}
export function sortRows<T>(rows: T[], filter: Filter, value: (row: T, e: Expr) => Scalar) {
  if (!filter.order.length) return rows;
  const keyed = rows.map((row) => ({ row, keys: filter.order.map((o) => value(row, o.expr)) }));
  keyed.sort((a, b) => {
    for (const [i, o] of filter.order.entries()) {
      const n = compare(a.keys[i], b.keys[i]);
      if (n) return o.descending ? -n : n;
    }
    return 0;
  });
  return keyed.map((item) => item.row);
}
function position(e: Expr, n: number) {
  if (e.kind !== 'literal' || typeof e.value !== 'number' || !Number.isInteger(e.value)) return -1;
  if (e.value < 1 || e.value > n) fail('ER_BAD_FIELD_ERROR', 'Unknown column position ' + e.value);
  return e.value - 1;
}
type Item = { expr: Expr; column: { -readonly [P in keyof Field]: Field[P] }; index?: number };
export function select(
  ctx: Context,
  s: Select,
  outer?: Scope,
  initial = new Map<string, ResultSet>(),
  describe = false,
): ResultSet {
  if (s.union) {
    // The trailing ORDER BY and LIMIT apply to the entire unparenthesized union.
    const parts: Select[] = [];
    let last = s;
    while (last.union) {
      parts.push(last);
      last = last.union.next;
    }
    parts.push(last);
    const shared = new Map(initial);
    for (const [alias, stmt] of s.ctes ?? [])
      shared.set(lower(alias), select(ctx, stmt, outer, shared, describe));
    const sets = parts.map((part) =>
      select(
        ctx,
        {
          ...part,
          ctes: part === s ? [] : part.ctes,
          union: undefined,
          order: [],
          limit: undefined,
          offset: undefined,
        },
        outer,
        shared,
        describe,
      ),
    );
    const columns = sets[0].columns;
    let rows = sets[0].rows;
    for (let i = 1; i < sets.length; i++) {
      if (sets[i].columns.length !== columns.length)
        fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', 'UNION column count mismatch');
      rows = rows.concat(sets[i].rows);
      if (!parts[i - 1].union!.all) rows = [...new Map(rows.map((row) => [key(row), row])).values()];
    }
    const frame = { fields: columns, row: [] };
    for (const o of last.order) validate(o.expr, frame);
    rows = sortRows(rows, last, (row, e) => {
      const i = position(e, columns.length);
      return i < 0 ? evaluate(ctx, e, { fields: columns, row }) : row[i];
    });
    return { ...result(slice(ctx, last, rows)), columns };
  }
  const ctes = new Map(initial);
  for (const [alias, stmt] of s.ctes ?? [])
    ctes.set(lower(alias), select(ctx, stmt, outer, ctes, describe));
  const sub = (stmt: Select, parent: Scope) => select(ctx, stmt, parent, ctes);
  let fields: Field[] = [],
    rows: Row[] = describe ? [] : [[]];
  const aliases = new Set<string>();
  const hidden = new Set<number>();
  for (const src of s.sources) {
    if (aliases.has(lower(src.alias))) fail('ER_NONUNIQ_TABLE', 'Duplicate table alias ' + src.alias);
    aliases.add(lower(src.alias));
    const r =
      'table' in src.source
        ? source(
            ctx,
            src.source,
            ctes,
            src.alias,
            s.sources.length === 1 && !describe ? s.where : undefined,
          )
        : select(ctx, src.source, outer, ctes, describe);
    const right = r.columns.map((f) => ({ ...f, table: src.alias }));
    const pairs = (src.using ?? []).map((n) => {
      const i = resolve(fields, n),
        j = resolve(right, n);
      if (i < 0 || j < 0) fail('ER_BAD_FIELD_ERROR', 'Unknown USING column ' + n);
      hidden.add(fields.length + j);
      qualifiedOnly.add(right[j]);
      return [i, j];
    });
    const joined = [...fields, ...right];
    const scope: Scope = { fields: joined, row: [], outer, select: sub };
    if (src.on) validate(src.on, scope);
    if (!describe) {
      if (!fields.length && rows.length === 1 && rows[0].length === 0 && !src.on && !pairs.length)
        rows = r.rows;
      else {
        const matches = new Set<number>(),
          out: Row[] = [];
        const candidates = hashJoin(fields, right, r.rows, src.on, pairs);
        for (const a of rows) {
          let matched = false;
          for (const j of candidates ? candidates(a) : r.rows.keys()) {
            const b = r.rows[j];
            if (!pairs.every(([i, k]) => a[i] !== null && b[k] !== null && !compare(a[i], b[k])))
              continue;
            const row = a.concat(b);
            if (src.on && !truth(evaluate(ctx, src.on, { ...scope, row }))) continue;
            out.push(row);
            matched = true;
            if (src.join === 'right') matches.add(j);
          }
          if (!matched && src.join === 'left') out.push(a.concat(Array(right.length).fill(null)));
        }
        if (src.join === 'right')
          r.rows.forEach((b, j) => {
            if (!matches.has(j)) {
              const row = Array(fields.length).fill(null).concat(b);
              for (const [i, k] of pairs) row[i] = b[k];
              out.push(row);
            }
          });
        rows = out;
      }
    }
    fields = joined;
  }
  const scope: Scope = { fields, row: [], outer, select: sub };
  const items: Item[] = [];
  for (const p of s.projections) {
    const e = p.expr;
    if (e.kind === 'field' && e.name === '*') {
      const before = items.length;
      fields.forEach((f, index) => {
        if (e.table ? lower(f.table ?? '') === lower(e.table) : !hidden.has(index))
          items.push({ expr: e, column: { ...f }, index });
      });
      if (items.length === before) fail('ER_BAD_FIELD_ERROR', 'Unknown table for *');
      continue;
    }
    validate(e, scope);
    const i = e.kind === 'field' ? resolve(fields, e.name, e.table) : -1;
    const column: Field = {
      ...(i >= 0 ? fields[i] : {}),
      name: p.alias ?? (i >= 0 ? fields[i].name : p.label),
    };
    items.push({ expr: e, column, index: i >= 0 ? i : undefined });
  }
  const names = items.map((i) => lower(i.column.name));
  if (s.where) validate(s.where, scope);
  for (const e of [...s.group, ...s.order.map((o) => o.expr), ...(s.having ? [s.having] : [])])
    validate(e, scope, names);
  if (s.where) rows = rows.filter((row) => truth(evaluate(ctx, s.where!, { ...scope, row })));
  const grouped =
    s.group.length > 0 ||
    items.some((p) => aggregate(p.expr)) ||
    !!(s.having && aggregate(s.having)) ||
    s.order.some((o) => aggregate(o.expr));
  const scopes: Scope[] = [];
  if (grouped) {
    const groups = new Map<string, Row[]>();
    if (!s.group.length) groups.set('', rows);
    else
      for (const row of rows) {
        const values = s.group.map((e) => {
          let i = position(e, items.length);
          if (i < 0 && e.kind === 'field' && !e.table && resolve(fields, e.name) < 0)
            i = names.indexOf(lower(e.name));
          return evaluate(ctx, i < 0 ? e : items[i].expr, { ...scope, row });
        });
        const k = key(values);
        const g = groups.get(k);
        if (g) g.push(row);
        else groups.set(k, [row]);
      }
    for (const group of groups.values()) scopes.push({ ...scope, row: group[0] ?? [], group });
  } else for (const row of rows) scopes.push({ ...scope, row });
  if (!describe)
    computeWindows(ctx, scopes, [...items.map((i) => i.expr), ...s.order.map((o) => o.expr)]);
  const seen = new Set<string>();
  const projected: { scope: Scope; row: Row }[] = [];
  if (!describe)
    for (const frame of scopes) {
      const row = items.map(({ expr, index, column }) => {
        const v = index === undefined ? evaluate(ctx, expr, frame) : (frame.row[index] ?? null);
        if (Decimal.isDecimal(v)) {
          column.type = T.NewDecimal;
          column.decimals = scaleOf(expr, fields) ?? v.dp();
          return v.toFixed(column.decimals);
        }

        return output(v);
      });
      const aliases = new Map<string, Scalar>(
        names.map((n, i) => [
          n,
          items[i].column.type === T.NewDecimal && row[i] !== null ? new Exact(String(row[i])) : row[i],
        ]),
      );
      const computed = { ...frame, aliases };
      if (s.having && !truth(evaluate(ctx, s.having, computed))) continue;
      if (s.distinct) {
        const k = key(row);
        if (seen.has(k)) continue;
        seen.add(k);
      }
      projected.push({ scope: computed, row });
    }
  const ordered = sortRows(projected, s, ({ row, scope }, e) => {
    const i = position(e, row.length);
    return i < 0
      ? evaluate(ctx, e, scope)
      : items[i].column.type === T.NewDecimal && row[i] !== null
        ? new Exact(String(row[i]))
        : row[i];
  });
  const data = slice(ctx, s, ordered).map((r) => r.row);
  const columns = items.map(({ column }, i) => {
    if (column.type !== undefined) return column;
    const types = new Set<T>();
    for (const row of data) if (row[i] !== null) types.add(infer(row[i]));
    const type =
      types.size <= 1
        ? ([...types][0] ?? T.VarString)
        : types.size === 2 && types.has(T.Double) && types.has(T.LongLong)
          ? T.Double
          : T.VarString;
    return { ...column, type, ...(type === T.Blob ? { characterSet: 63 } : {}) };
  });
  return { ...result(data), columns };
}
