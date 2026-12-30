import {
  MySqlColumnFlag as F,
  MySqlColumnType as T,
  MySqlError,
  type MySqlResultColumnDefinition as Field,
} from 'mysql-protocol';
import {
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
  children,
  compare,
  evaluate,
  key,
  numeric,
  qualifiedOnly,
  resolve,
  returnsJson,
  scaleOf,
  text,
  truth,
  typedValue,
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
  // COM_STMT_PREPARE requests metadata before LIMIT and OFFSET are bound.
  // EXPLAIN and execution still validate their actual values.
  if (ctx.preparing) return rows;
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

const integerTypes = [T.Tiny, T.Short, T.Int24, T.Long, T.LongLong];
const blobTypes = new Set([T.TinyBlob, T.MediumBlob, T.LongBlob, T.Blob]);
const numericTypes = new Set([...integerTypes, T.NewDecimal, T.Float, T.Double]);

function unionField(name: string, inputs: Field[]): Field {
  const fields = inputs.filter((f) => f.type !== T.Null);
  if (!fields.length)
    return { name, type: T.String, characterSet: 63, flags: F.Binary, columnLength: 0 };
  const types = new Set(fields.map((f) => f.type!));
  const decimals = Math.max(...fields.map((f) => f.decimals ?? 0));
  if (fields.every((f) => numericTypes.has(f.type!))) {
    const unsigned = fields.every((f) => (f.flags ?? 0) & F.Unsigned);
    const base = { name, characterSet: 63, flags: unsigned ? F.Unsigned : 0 };
    if (types.has(T.Double) || types.has(T.Float)) {
      const type = types.has(T.Double) || types.has(T.NewDecimal) ? T.Double : T.Float;
      return { ...base, type, decimals: 31 };
    }
    // A signed result needs one more bit than its widest unsigned input.
    const width = Math.max(
      ...fields.map(
        (f) => integerTypes.indexOf(f.type!) + Number(!unsigned && !!((f.flags ?? 0) & F.Unsigned)),
      ),
    );
    const type = types.has(T.NewDecimal) ? T.NewDecimal : (integerTypes[width] ?? T.NewDecimal);
    return { ...base, type, decimals };
  }
  const type = fields[0].type!;
  if (types.size === 1 && type === T.Json) return { name, type, characterSet: 63 };
  if (types.size === 1 && !blobTypes.has(type) && type !== T.String && type !== T.VarString)
    return { name, type, decimals };
  const binary = fields.some(
    (f) =>
      (f.type === T.String || f.type === T.VarString || blobTypes.has(f.type!)) && f.characterSet === 63,
  );
  const blob = types.has(T.Json) || fields.some((f) => blobTypes.has(f.type!));
  return {
    name,
    type: blob ? T.Blob : T.VarString,
    characterSet: binary ? 63 : 45,
    flags: binary || types.has(T.Json) ? F.Binary : 0,
  };
}

// Coerce before DISTINCT and ORDER BY. An empty branch contributes its declared
// type and scale, while a leading NULL only supplies the result label.
function unionColumns(sets: ResultSet[]): Field[] {
  const first = sets[0].columns;
  if (sets.some((set) => set.columns.length !== first.length))
    fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', 'UNION column count mismatch');
  return first.map(({ name }, i) => {
    const field = unionField(
      name,
      sets.map((set) => set.columns[i]),
    );
    for (const set of sets) {
      for (const row of set.rows) {
        const v = row[i];
        if (v === null) continue;
        if (field.type === T.NewDecimal) row[i] = numeric(v).toFixed(field.decimals!);
        else if (field.type === T.Double || field.type === T.Float) row[i] = Number(v);
        else if (field.type === T.VarString || field.type === T.Blob)
          row[i] =
            field.characterSet === 63 ? (v instanceof Uint8Array ? v : Buffer.from(text(v))) : text(v);
      }
    }
    return field;
  });
}

function hasWindow(e: Expr): boolean {
  return e.kind === 'window' || children(e).some(hasWindow);
}

// Bind only referenced labels. Array results may repeat a label, and projecting
// the same source column twice still leaves an unambiguous reference.
function projectedIndex(name: string, items: Item[], names: string[], fields: Field[]) {
  let match = -1;
  let original = -1;
  let ambiguous = false;
  for (const [i, { index }] of items.entries()) {
    if (names[i] === name) {
      if (index === undefined) return i;
      if (match >= 0 && items[match].index !== index)
        fail('ER_NON_UNIQ_ERROR', "Column '" + name + "' is ambiguous");
      match = i;
    } else if (index !== undefined && lower(fields[index].name) === name) {
      if (original >= 0 && items[original].index !== index) ambiguous = true;
      original = i;
    }
  }
  if (match >= 0) return match;
  if (ambiguous) fail('ER_NON_UNIQ_ERROR', "Column '" + name + "' is ambiguous");
  return original;
}

// A writer replaces the table's row array. Keep one ordering per snapshot,
// shared by readers paging through that immutable array.
const orderedPages = new WeakMap<Row[], { index: number; descending: boolean; rows: Row[] }>();
function primaryPage(
  ctx: Context,
  s: Select,
  rows: Row[],
  fields: Field[],
  items: Item[],
  aliases: Map<string, number>,
): ResultSet | undefined {
  if (
    !s.limit ||
    s.order.length !== 1 ||
    s.sources.length !== 1 ||
    s.where ||
    s.distinct ||
    s.group.length ||
    s.having ||
    !items.every((item) => item.index !== undefined)
  )
    return;
  const { expr, descending } = s.order[0];
  if (expr.kind !== 'field') return;
  const alias = expr.table ? undefined : aliases.get(lower(expr.name));
  const index = alias === undefined ? resolve(fields, expr.name, expr.table) : items[alias].index!;
  if (index < 0 || !((fields[index].flags ?? 0) & F.PrimaryKey)) return;
  let cached = orderedPages.get(rows);
  if (!cached || cached.index !== index || cached.descending !== descending) {
    const ordered = sortRows(rows, s, (row) => typedValue(fields[index], row[index]));
    cached = { index, descending, rows: ordered };
    orderedPages.set(rows, cached);
  }
  const page = slice(ctx, s, cached.rows).map((row) => items.map((item) => row[item.index!]));
  return { ...result(page), columns: items.map((item) => item.column) };
}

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
    const columns = unionColumns(sets);
    // JSON comparisons are case-sensitive even when a mixed result is sent as text.
    const sensitive = columns.map((f) => f.type === T.Json || !!((f.flags ?? 0) & F.Binary));
    const distinctKey = sensitive.some(Boolean)
      ? (row: Row) =>
          key(row.map((v, i) => (sensitive[i] && typeof v === 'string' ? Buffer.from(v) : v)))
      : key;
    let rows = sets[0].rows;
    for (let i = 1; i < sets.length; i++) {
      rows = rows.concat(sets[i].rows);
      if (!parts[i - 1].union!.all)
        rows = [...new Map(rows.map((row) => [distinctKey(row), row])).values()];
    }
    const frame = { fields: columns, row: [] };
    for (const o of last.order) validate(o.expr, frame);
    rows = sortRows(rows, last, (row, e) => {
      const i = position(e, columns.length);
      return i < 0 ? evaluate(ctx, e, { fields: columns, row }) : typedValue(columns[i], row[i]);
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
  let wildcard: number[] = [];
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
      return [i, j];
    });
    const joined = [...fields, ...right];
    const incoming = right.map((_, j) => fields.length + j);
    if (pairs.length) {
      // The preserved side supplies the shared columns. Keep both original values
      // available to qualified references, including NULLs in unmatched rows.
      const reversed = src.join === 'right';
      const common = new Set<number>();
      for (const [i, j] of pairs) {
        common.add(reversed ? fields.length + j : i);
        qualifiedOnly.add(reversed ? fields[i] : right[j]);
      }
      const visible = reversed ? incoming.concat(wildcard) : wildcard.concat(incoming);
      wildcard = visible
        .filter((i) => common.has(i))
        .concat(visible.filter((i) => !common.has(i) && !qualifiedOnly.has(joined[i])));
    } else wildcard = wildcard.concat(incoming);
    const scope: Scope = { fields: joined, row: [], outer, select: sub };
    if (src.on) validate(src.on, scope);
    if (!describe) {
      if (!fields.length && rows.length === 1 && rows[0].length === 0 && !src.on && !pairs.length)
        rows = r.rows;
      else {
        const out: Row[] = [];
        const reversed = src.join === 'right';
        const preserved = reversed ? r.rows : rows;
        const other = reversed ? rows : r.rows;
        const candidates = reversed
          ? hashJoin(
              right,
              fields,
              other,
              src.on,
              pairs.map(([i, j]) => [j, i]),
            )
          : hashJoin(fields, right, other, src.on, pairs);
        for (const base of preserved) {
          let matched = false;
          for (const j of candidates ? candidates(base) : other.keys()) {
            const a = reversed ? other[j] : base;
            const b = reversed ? base : other[j];
            if (
              !pairs.every(
                ([i, k]) =>
                  a[i] !== null &&
                  b[k] !== null &&
                  !compare(typedValue(fields[i], a[i]), typedValue(right[k], b[k])),
              )
            )
              continue;
            const row = a.concat(b);
            if (src.on && !truth(evaluate(ctx, src.on, { ...scope, row }))) continue;
            out.push(row);
            matched = true;
          }
          if (!matched && src.join === 'left') out.push(base.concat(Array(right.length).fill(null)));
          if (!matched && reversed) out.push(Array(fields.length).fill(null).concat(base));
        }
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
      for (const index of e.table ? fields.keys() : wildcard) {
        const f = fields[index];
        if (!e.table || lower(f.table ?? '') === lower(e.table))
          items.push({ expr: e, column: { ...f }, index });
      }
      if (items.length === before) fail('ER_BAD_FIELD_ERROR', 'Unknown table for *');
      continue;
    }
    validate(e, scope);
    const i = e.kind === 'field' ? resolve(fields, e.name, e.table) : -1;
    const column: Field = {
      ...(i >= 0 ? fields[i] : {}),
      ...(returnsJson(e, fields) ? { type: T.Json, characterSet: 63 } : {}),
      ...(e.kind === 'decimal' ? { type: T.NewDecimal, decimals: scaleOf(e, fields) } : {}),
      name: p.alias ?? (i >= 0 ? fields[i].name : p.label),
    };
    items.push({ expr: e, column, index: i >= 0 ? i : undefined });
  }
  const names = items.map((i) => lower(i.column.name));
  if (s.where) validate(s.where, scope);
  const lookup = (name: string) => projectedIndex(name, items, names, fields);
  const orderColumns = new Map<string, number>();
  for (const o of s.order) {
    position(o.expr, items.length);
    validate(o.expr, scope, (name, table) => {
      if (table) return false;
      const i = lookup(name);
      if (i < 0) return false;
      orderColumns.set(name, i);
      return true;
    });
  }
  const groupColumns = new Set<number>();
  const keys = s.group.map((e) => {
    validate(e, scope, (name, table) => !table && lookup(name) >= 0);
    let i = position(e, items.length);
    if (i < 0 && e.kind === 'field') {
      const index = resolve(fields, e.name, e.table);
      if (index >= 0) groupColumns.add(index);
      else if (!e.table) i = lookup(lower(e.name));
    }
    const index = items[i]?.index;
    if (index !== undefined) groupColumns.add(index);
    return i < 0 ? { expr: e, index: undefined } : items[i];
  });
  const early = new Map<string, number>();
  // In an aggregate argument, input columns take precedence over aliases.
  const inputAlias: Scope['fallback'] = (name) => {
    const i = lookup(name);
    if (i < 0) return;
    return (row) => evaluate(ctx, items[i].expr, { ...row, fallback: undefined });
  };
  if (s.having) {
    if (hasWindow(s.having))
      throw new MySqlError('Window function in HAVING', { errno: 3593, sqlState: 'HY000' });
    validate(s.having, { ...scope, fallback: inputAlias }, (name, table) => {
      const i = table ? -1 : lookup(name);
      if (i < 0 || groupColumns.size) {
        const index = resolve(fields, name, table);
        if (groupColumns.has(index)) return false;
        if (i < 0) {
          if (index >= 0 && !items.some((item) => item.index === index))
            fail('ER_BAD_FIELD_ERROR', "Unknown column '" + name + "' in HAVING");
          return false;
        }
      }
      if (hasWindow(items[i].expr))
        throw new MySqlError('Window function alias ' + name + ' in HAVING', {
          errno: 3594,
          sqlState: 'HY000',
        });
      early.set(name, i);
      return true;
    });
  }
  if (!describe && s.limit) {
    const page = primaryPage(ctx, s, rows, fields, items, orderColumns);
    if (page) return page;
  }
  if (s.where) rows = rows.filter((row) => truth(evaluate(ctx, s.where!, { ...scope, row })));
  const grouped =
    s.group.length > 0 ||
    items.some((p) => aggregate(p.expr)) ||
    !!(s.having && aggregate(s.having)) ||
    s.order.some((o) => aggregate(o.expr));
  const project = ({ expr, index, column }: Item, frame: Scope) => {
    const v = index === undefined ? evaluate(ctx, expr, frame) : (frame.row[index] ?? null);
    if (Decimal.isDecimal(v)) {
      column.type = T.NewDecimal;
      column.decimals = scaleOf(expr, fields) ?? v.dp();
      return v.toFixed(column.decimals);
    }
    return output(v);
  };
  const typed = (i: number, value: Value) => typedValue(items[i].column, value);
  const scopes: (Scope & { partial?: Row })[] = [];
  function include(frame: Scope) {
    if (describe) return;
    if (!s.having) {
      scopes.push(frame);
      return;
    }
    const partial: Row = [];
    function projected(i: number) {
      if (partial[i] === undefined) partial[i] = project(items[i], frame);
      return typed(i, partial[i]);
    }
    const aliases = new Map<string, Scalar>();
    for (const [name, i] of early) aliases.set(name, projected(i));
    // Correlated subqueries look in the outer input first, then the SELECT list.
    // Bind lazily so unused expressions never run for a discarded group.
    const correlated: Scope['fallback'] = (name) => {
      const i = lookup(name);
      if (i < 0) return;
      if (aggregate(items[i].expr))
        throw new MySqlError('Reference to group function ' + name, { errno: 1247, sqlState: '42S22' });
      if (hasWindow(items[i].expr))
        throw new MySqlError('Window function alias ' + name + ' in HAVING', {
          errno: 3594,
          sqlState: 'HY000',
        });
      return () => projected(i);
    };
    const having: Scope = {
      ...frame,
      aliases,
      fallback: inputAlias,
      select: (stmt, parent) => sub(stmt, { ...parent, aliases: undefined, fallback: correlated }),
    };
    if (truth(evaluate(ctx, s.having, having))) scopes.push({ ...frame, partial });
  }
  if (grouped) {
    const groups = new Map<string, Row[]>();
    if (!s.group.length) groups.set('', rows);
    else {
      for (const row of rows) {
        const values = keys.map(({ expr, index }) =>
          index === undefined
            ? evaluate(ctx, expr, { ...scope, row })
            : typedValue(fields[index], row[index]),
        );
        const k = key(values);
        const g = groups.get(k);
        if (g) g.push(row);
        else groups.set(k, [row]);
      }
    }
    for (const group of groups.values()) include({ ...scope, row: group[0] ?? [], group });
  } else for (const row of rows) include({ ...scope, row });
  if (!describe)
    computeWindows(ctx, scopes, [...items.map((i) => i.expr), ...s.order.map((o) => o.expr)]);
  const seen = new Set<string>();
  const projected: { scope: Scope; row: Row }[] = [];
  if (!describe)
    for (const frame of scopes) {
      const row = items.map((item, i) =>
        frame.partial?.[i] === undefined ? project(item, frame) : frame.partial[i],
      );
      const aliases = new Map<string, Scalar>();
      for (const [name, i] of orderColumns) aliases.set(name, typed(i, row[i]));
      const computed = { ...frame, aliases };
      if (s.distinct) {
        const k = key(row);
        if (seen.has(k)) continue;
        seen.add(k);
      }
      projected.push({ scope: computed, row });
    }
  const ordered = sortRows(projected, s, ({ row, scope }, e) => {
    const i = position(e, row.length);
    return i < 0 ? evaluate(ctx, e, scope) : typed(i, row[i]);
  });
  const data = slice(ctx, s, ordered).map((r) => r.row);
  const columns = items.map(({ column, expr }, i) => {
    if (column.type !== undefined) return column;
    const types = new Set<T>();
    let unsigned = false,
      negative = false,
      wide = false;
    function inspect(v: Value) {
      types.add(infer(v));
      if (typeof v === 'number' || typeof v === 'bigint') negative ||= v < 0;
      if (typeof v === 'bigint') {
        unsigned ||= v > 0x7fffffffffffffffn;
        wide ||= v < -0x8000000000000000n || v > 0xffffffffffffffffn;
      }
    }
    if (expr.kind === 'literal' && expr.value instanceof Uint8Array)
      return { ...column, type: T.VarString, characterSet: 63, flags: F.Binary };
    if (expr.kind === 'literal' && expr.approximate) types.add(T.Double);
    else if (expr.kind === 'literal') inspect(expr.value);
    else if (expr.kind === 'parameter') inspect(ctx.params[expr.index]);
    // A computed column has one wire type across all pages, even when a
    // signed value and an unsigned value land on different pages.
    else for (const { row } of projected) if (row[i] !== null) inspect(row[i]);
    if (!types.size) {
      const decimals = scaleOf(expr, fields);
      if (decimals !== undefined) return { ...column, type: T.NewDecimal, decimals };
    }
    const type =
      types.size <= 1
        ? ([...types][0] ?? T.VarString)
        : types.size === 2 && types.has(T.Double) && types.has(T.LongLong)
          ? T.Double
          : T.VarString;
    if (type === T.LongLong && (wide || (unsigned && negative))) {
      for (const row of data) if (row[i] !== null) row[i] = text(row[i]);
      return { ...column, type: T.NewDecimal, decimals: 0 };
    }
    if (type === T.LongLong && unsigned) return { ...column, type, flags: F.Unsigned };
    return { ...column, type, ...(type === T.Blob ? { characterSet: 63 } : {}) };
  });
  return { ...result(data), columns };
}
