import {
  MySqlColumnFlag as F,
  MySqlColumnType as T,
  MySqlError,
  type MySqlResultColumnDefinition,
} from 'mysql-protocol';
import {
  Exact,
  database,
  fail,
  indexOf,
  int,
  lower,
  output,
  result,
  table,
  unsupported,
  type Column,
  type Context,
  type Expr,
  type Key,
  type Name,
  type Row,
  type Scalar,
  type Statement,
  type Table,
  type Value,
} from './model.js';
import { children, compare, evaluate, key, like, text, truth, validate } from './expressions.js';

const widths = new Map(
  Object.entries({ tinyint: 8, smallint: 16, mediumint: 24, int: 32, bigint: 64, year: 16 }),
);
const wireTypes: Record<string, T> = {
  tinyint: T.Tiny,
  smallint: T.Short,
  mediumint: T.Int24,
  int: T.Long,
  bigint: T.LongLong,
  year: T.Year,
  decimal: T.NewDecimal,
  double: T.Double,
  float: T.Float,
  date: T.Date,
  time: T.Time,
  datetime: T.DateTime,
  timestamp: T.Timestamp,
  json: T.Json,
  char: T.String,
  binary: T.String,
  varbinary: T.VarString,
  blob: T.Blob,
  tinyblob: T.TinyBlob,
  mediumblob: T.MediumBlob,
  longblob: T.LongBlob,
};
export function metadata(t: Table, schema: string, alias = t.name): MySqlResultColumnDefinition[] {
  return t.columns.map((c) => {
    const type = wireTypes[c.type] ?? T.VarString;
    const binary = /binary|blob/.test(c.type);
    let flags =
      (c.nullable ? 0 : F.NotNull) |
      (c.unsigned ? F.Unsigned : 0) |
      (c.auto ? F.AutoIncrement : 0) |
      (binary ? F.Binary : 0);
    for (const k of t.keys)
      if (k.columns.some((n) => lower(n) === lower(c.name)))
        flags |=
          k.name === 'PRIMARY'
            ? F.PrimaryKey
            : k.unique && k.columns.length === 1
              ? F.UniqueKey
              : F.MultipleKey;
    return {
      name: c.name,
      originalName: c.name,
      table: alias,
      originalTable: t.name,
      schema,
      type,
      flags,
      characterSet: binary || type === T.Json ? 63 : 45,
      columnLength: c.size
        ? c.size * (type === T.VarString && !binary ? 4 : 1)
        : widths.has(c.type)
          ? 20
          : 65535,
      decimals:
        c.scale ??
        (type === T.Double || type === T.Float ? 31 : /time|timestamp/.test(c.type) ? (c.size ?? 0) : 0),
    };
  });
}
export function typeName(c: Column) {
  return (
    c.type +
    (c.values
      ? '(' + c.values.map(quote).join(',') + ')'
      : c.size !== undefined
        ? '(' + c.size + (c.scale !== undefined ? ',' + c.scale : '') + ')'
        : '') +
    (c.unsigned ? ' unsigned' : '')
  );
}
function temporal(c: Column, s: string): string {
  const date = c.type !== 'time',
    time = c.type !== 'date';
  const invalid = () => fail('ER_TRUNCATED_WRONG_VALUE', 'Incorrect ' + c.type + ' value for ' + c.name);
  let datePart = '';
  if (date) {
    const parts = /^(\d{4})-(\d\d)-(\d\d)(?:[ T]|$)/.exec(s);
    if (!parts) return invalid();
    datePart = s.slice(0, 10);
    const d = new Date(datePart + 'T00:00:00Z');
    if (+parts[1] < 1000 || isNaN(+d) || d.toISOString().slice(0, 10) !== datePart) return invalid();
    s = s.slice(11) || '00:00:00';
  }
  if (!time) return datePart;
  const parts = /^(-?)(\d{1,3}):(\d\d):(\d\d)(?:\.(\d{1,6}))?$/.exec(s);
  if (!parts || (date && parts[1]) || +parts[2] > (date ? 23 : 838) || +parts[3] > 59 || +parts[4] > 59)
    return invalid();
  return (
    (date ? datePart + ' ' : '') +
    parts[1] +
    parts[2].padStart(2, '0') +
    ':' +
    parts[3] +
    ':' +
    parts[4] +
    (c.size ? '.' + (parts[5] ?? '').padEnd(c.size, '0').slice(0, c.size) : '')
  );
}
export function convert(c: Column, v: Scalar): Value {
  if (v === null) {
    if (!c.nullable) fail('ER_BAD_NULL_ERROR', "Column '" + c.name + "' cannot be null");
    return null;
  }
  const range = () =>
    fail('ER_WARN_DATA_OUT_OF_RANGE', "Out of range value for column '" + c.name + "'");
  const tooLong = () => fail('ER_DATA_TOO_LONG', "Data too long for column '" + c.name + "'");
  const s = text(v);
  if (widths.has(c.type) || ['decimal', 'float', 'double'].includes(c.type)) {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s.trim()))
      fail('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'Incorrect ' + c.type + ' value for ' + c.name);
    const n = new Exact(s.trim());
    if (!n.isFinite() || n.e > 308 || (c.unsigned && n.isNegative() && !n.isZero())) return range();
    const width = widths.get(c.type);
    if (width) {
      const x = BigInt(n.round().toFixed()),
        bound = 1n << BigInt(width - (c.unsigned ? 0 : 1));
      if (x >= bound || x < (c.unsigned ? 0n : -bound)) return range();
      return int(x);
    }
    if (c.type === 'decimal') {
      const rounded = n.toDecimalPlaces(c.scale!);
      if (!rounded.isZero() && rounded.e >= c.size! - c.scale!) return range();
      return rounded.toFixed(c.scale);
    }
    const value = c.type === 'float' ? Math.fround(+s) : +s;
    return Number.isFinite(value) ? value : range();
  }
  if (c.type === 'json') {
    try {
      return JSON.stringify(JSON.parse(s));
    } catch {
      fail('ER_INVALID_JSON_TEXT', 'Invalid JSON text in ' + c.name);
    }
  }
  if (c.type === 'date' || c.type.includes('time')) return temporal(c, s);
  if (/binary|blob/.test(c.type)) {
    const bytes = Buffer.from(v instanceof Uint8Array ? v : s);
    if (c.size !== undefined && bytes.length > c.size) return tooLong();
    if (c.type === 'binary' && bytes.length < c.size!) {
      const padded = Buffer.alloc(c.size!);
      bytes.copy(padded);
      return padded;
    }
    return bytes;
  }
  if (c.values)
    return (
      c.values.find((x) => !compare(s, x)) ??
      fail('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'Invalid ENUM value for ' + c.name)
    );
  if (c.size !== undefined && Array.from(s).length > c.size) return tooLong();
  return c.type === 'char' ? s.replace(/ +$/, '') : s;
}
export function defaultFor(ctx: Context, c: Column): Value {
  if (c.default) return convert(c, evaluate(ctx, c.default));
  if (!c.nullable && !c.auto)
    fail('ER_NO_DEFAULT_FOR_FIELD', "Field '" + c.name + "' doesn't have a default value");
  return null;
}
function uniqueNames(names: string[], column: boolean) {
  if (new Set(names.map(lower)).size !== names.length)
    fail(
      column ? 'ER_DUP_FIELDNAME' : 'ER_DUP_KEYNAME',
      'Duplicate ' + (column ? 'column' : 'key') + ' name',
    );
}
export function schemaCheck(ctx: Context, t: Table, db: string) {
  if (!t.columns.length) fail('ER_TABLE_MUST_HAVE_COLUMNS', 'A table must have at least one column');
  uniqueNames(
    t.columns.map((c) => c.name),
    true,
  );
  if (t.keys.filter((k) => k.name === 'PRIMARY').length > 1)
    fail('ER_MULTIPLE_PRI_KEY', 'Multiple primary key defined');
  uniqueNames(
    t.keys.map((k) => k.name),
    false,
  );
  for (const k of t.keys) {
    uniqueNames(k.columns, true);
    for (const n of k.columns) {
      const c = t.columns[indexOf(t.columns, n)];
      if (k.name === 'PRIMARY') c.nullable = false;
    }
  }
  const auto = t.columns.filter((c) => c.auto);
  if (
    auto.length > 1 ||
    auto.some((c) => !widths.has(c.type) || !t.keys.some((k) => lower(k.columns[0]) === lower(c.name)))
  )
    throw new MySqlError('AUTO_INCREMENT requires a single indexed integer column', {
      errno: 1075,
      sqlState: '42000',
    });
  for (const c of t.columns) if (c.default) defaultFor(ctx, c);
  checkForeignColumns(ctx, t, db);
  for (const check of t.checks) validate(check, { fields: metadata(t, db), row: [] });
}
function checkForeignColumns(ctx: Context, t: Table, db: string) {
  for (const fk of t.foreign) {
    const parent = database(ctx.catalog, fk.target.database ?? db).get(fk.target.table);
    if (
      !parent ||
      fk.columns.length !== fk.references.length ||
      !parent.keys.some(
        (k) => k.unique && k.columns.map(lower).join('\0') === fk.references.map(lower).join('\0'),
      )
    )
      fail('ER_CANNOT_ADD_FOREIGN', 'Invalid foreign key ' + fk.name);
    for (const [i, n] of fk.columns.entries()) {
      const c = t.columns[indexOf(t.columns, n)],
        ref = parent.columns[indexOf(parent.columns, fk.references[i])];
      if (
        c.type !== ref.type ||
        c.unsigned !== ref.unsigned ||
        (!c.nullable && [fk.onDelete, fk.onUpdate].includes('set null'))
      )
        fail('ER_CANNOT_ADD_FOREIGN', 'Incompatible foreign key ' + fk.name);
    }
  }
}
// Move a disposable cache to the new table version. A reader of an older
// snapshot can always rebuild it from that snapshot's immutable rows.
const uniqueCache = new WeakMap<Table, UniqueIndexes>();
export function writableIndexes(old: Table, next: Table) {
  const indexes = uniqueCache.get(old) ?? new UniqueIndexes(old);
  uniqueCache.delete(old);
  uniqueCache.set(next, indexes);
  return indexes;
}
export class UniqueIndexes {
  private indexes: { key: Key; positions: number[]; rows: Map<string, Row> }[];
  constructor(t: Table) {
    this.indexes = t.keys
      .filter((k) => k.unique)
      .map((k) => ({ key: k, positions: k.columns.map((n) => indexOf(t.columns, n)), rows: new Map() }));
    for (const row of t.rows) this.add(row);
  }
  conflicts(row: Row) {
    const conflicts = new Map<Row, Key>();
    for (const idx of this.indexes) {
      const parts = idx.positions.map((i) => row[i]);
      if (parts.includes(null)) continue;
      const match = idx.rows.get(key(parts));
      if (match) conflicts.set(match, idx.key);
    }
    return conflicts;
  }
  add(row: Row) {
    for (const idx of this.indexes) {
      const parts = idx.positions.map((i) => row[i]);
      if (parts.includes(null)) continue;
      const k = key(parts);
      if (idx.rows.has(k))
        fail('ER_DUP_ENTRY', `Duplicate entry '${parts.join('-')}' for key '${idx.key.name}'`);
      idx.rows.set(k, row);
    }
  }
  remove(row: Row) {
    for (const idx of this.indexes) idx.rows.delete(key(idx.positions.map((i) => row[i])));
  }
}
export function checkRows(ctx: Context, t: Table, db: string, changed?: Row[]) {
  const fields = metadata(t, db);
  for (const row of changed ?? t.rows) {
    for (const [i, c] of t.columns.entries())
      if (!c.nullable && row[i] === null) fail('ER_INVALID_USE_OF_NULL', 'Invalid NULL in ' + c.name);
    for (const expr of t.checks) {
      const v = evaluate(ctx, expr, { fields, row });
      if (v !== null && !truth(v))
        fail('ER_CHECK_CONSTRAINT_VIOLATED', 'Check constraint violated on ' + t.name);
    }
  }
  if (!changed) uniqueCache.set(t, new UniqueIndexes(t));
}
export function foreignCheck(ctx: Context, parentChange = false) {
  if (!ctx.variables.get('foreign_key_checks')) return;
  for (const [db, tables] of ctx.catalog)
    for (const t of tables.values())
      for (const fk of t.foreign) {
        const parent = ctx.catalog.get(fk.target.database ?? db)?.get(fk.target.table);
        if (
          !parent ||
          !parent.keys.some(
            (k) => k.unique && k.columns.map(lower).join('\0') === fk.references.map(lower).join('\0'),
          )
        )
          fail('ER_ROW_IS_REFERENCED_2', 'Referenced key on ' + fk.target.table);
        const refs = fk.references.map((n) => indexOf(parent.columns, n)),
          cols = fk.columns.map((n) => indexOf(t.columns, n));
        const keys = new Set(parent.rows.map((r) => key(refs.map((i) => r[i]))));
        for (const row of t.rows) {
          const parts = cols.map((i) => row[i]);
          if (!parts.includes(null) && !keys.has(key(parts)))
            fail(
              parentChange ? 'ER_ROW_IS_REFERENCED_2' : 'ER_NO_REFERENCED_ROW_2',
              'Foreign key constraint fails: ' + fk.name,
            );
        }
      }
}
export function writeTable(ctx: Context, name: Name): Table {
  const old = table(ctx, name);
  const copy = { ...old, rows: old.rows.slice() };
  database(ctx.catalog, name.database ?? ctx.database).set(name.table, copy);
  return copy;
}
function renameExpr(e: Expr, from: string, to: string) {
  if (e.kind === 'field' && lower(e.name) === lower(from)) e.name = to;
  for (const child of children(e)) renameExpr(child, from, to);
}
export function ddl(ctx: Context, s: Statement) {
  let affected = 0;
  switch (s.kind) {
    case 'createDatabase':
      if (ctx.catalog.has(s.database)) {
        if (!s.optional) fail('ER_DB_CREATE_EXISTS', 'Database already exists');
        return result();
      }
      ctx.catalog.set(s.database, new Map());
      return result([], [], 1);
    case 'dropDatabase': {
      const count = ctx.catalog.get(s.database)?.size ?? 0;
      if (!ctx.catalog.delete(s.database) && !s.optional)
        fail('ER_DB_DROP_EXISTS', 'Unknown database ' + s.database);
      if (ctx.database === s.database) ctx.database = '';
      foreignCheck(ctx, true);
      return result([], [], count);
    }
    case 'create': {
      const db = s.name.database ?? ctx.database,
        tables = database(ctx.catalog, db);
      if (tables.has(s.name.table)) {
        if (s.optional) return result();
        fail('ER_TABLE_EXISTS_ERROR', 'Table already exists: ' + s.name.table);
      }
      const source = s.like ? table(ctx, s.like) : s.schema;
      const t: Table = {
        ...structuredClone({
          columns: source.columns,
          keys: source.keys,
          foreign: s.like ? [] : source.foreign,
          checks: source.checks,
        }),
        name: s.name.table,
        sequence: { next: s.next },
        rows: [],
      };
      tables.set(t.name, t);
      schemaCheck(ctx, t, db);
      break;
    }
    case 'drop':
      for (const name of s.names) {
        if (!database(ctx.catalog, name.database ?? ctx.database).delete(name.table) && !s.optional)
          fail('ER_BAD_TABLE_ERROR', 'Unknown table ' + name.table);
      }
      break;
    case 'truncate': {
      const t = writeTable(ctx, s.name);
      t.rows = [];
      t.sequence = { next: 1n };
      break;
    }
    case 'alter': {
      const db = s.name.database ?? ctx.database,
        tables = database(ctx.catalog, db);
      const t = structuredClone(table(ctx, s.name));
      tables.set(t.name, t);
      for (const a of s.actions)
        switch (a.kind) {
          case 'modify': {
            const i = indexOf(t.columns, a.column.name);
            const column = structuredClone(a.column);
            const prior = t.columns[i];
            // MySQL reports copied rows for type conversions. A wider VARCHAR
            // can keep its existing length prefix when both widths fit.
            const widening =
              prior.type === column.type &&
              ['varchar', 'varbinary'].includes(column.type) &&
              column.size! >= prior.size! &&
              prior.size! * (prior.type === 'varchar' ? 4 : 1) < 256 ===
                column.size! * (column.type === 'varchar' ? 4 : 1) < 256;
            if (!widening && typeName(prior) !== typeName(column)) affected = t.rows.length;
            t.columns[i] = column;
            t.keys.push(...structuredClone(a.keys));
            for (const row of t.rows) {
              if (row[i] === null && !column.nullable)
                fail('ER_INVALID_USE_OF_NULL', 'Invalid NULL in ' + column.name);
              row[i] = convert(column, row[i]);
              if (column.auto && BigInt(String(row[i])) >= t.sequence.next)
                t.sequence.next = BigInt(String(row[i])) + 1n;
            }
            break;
          }
          case 'add':
            t.columns.push(a.column);
            t.keys.push(...a.keys);
            for (const r of t.rows) r.push(defaultFor(ctx, a.column));
            break;
          case 'drop': {
            const i = indexOf(t.columns, a.column);
            t.columns.splice(i, 1);
            for (const r of t.rows) r.splice(i, 1);
            t.keys = t.keys.filter((k) => !k.columns.some((n) => lower(n) === lower(a.column)));
            break;
          }
          case 'addIndex':
            t.keys.push(a.key);
            break;
          case 'dropIndex': {
            const i = t.keys.findIndex((k) => lower(k.name) === lower(a.name));
            if (i < 0) fail('ER_KEY_NOT_FOUND', 'Unknown index ' + a.name);
            t.keys.splice(i, 1);
            break;
          }
          case 'rename':
            if (tables.has(a.name)) fail('ER_TABLE_EXISTS_ERROR', 'Table exists: ' + a.name);
            tables.delete(t.name);
            t.name = a.name;
            tables.set(t.name, t);
            break;
          case 'renameColumn': {
            t.columns[indexOf(t.columns, a.from)].name = a.to;
            for (const k of [...t.keys, ...t.foreign])
              k.columns = k.columns.map((n) => (lower(n) === lower(a.from) ? a.to : n));
            t.checks.forEach((e) => renameExpr(e, a.from, a.to));
            break;
          }
          case 'increment': {
            const pos = t.columns.findIndex((c) => c.auto);
            if (pos >= 0)
              t.sequence.next = t.rows.reduce(
                (n, r) => (BigInt(String(r[pos])) >= n ? BigInt(String(r[pos])) + 1n : n),
                a.value || 1n,
              );
            break;
          }
        }
      schemaCheck(ctx, t, db);
      if (s.actions.some((a) => a.kind === 'modify')) {
        for (const [schema, children] of ctx.catalog)
          for (const child of children.values())
            if (
              child.foreign.some(
                (fk) => (fk.target.database ?? schema) === db && fk.target.table === t.name,
              )
            )
              checkForeignColumns(ctx, child, schema);
      }
      checkRows(ctx, t, db);
      break;
    }
    default:
      return unsupported(s.kind);
  }
  foreignCheck(ctx, true);
  return result([], [], affected);
}
function quote(s: string) {
  return "'" + s.replaceAll('\\', '\\\\').replaceAll("'", "''") + "'";
}
function ident(s: string) {
  return '`' + s.replaceAll('`', '``') + '`';
}
const infix = new Set([
  '+',
  '-',
  '*',
  '/',
  'div',
  'mod',
  '%',
  '=',
  '<>',
  '!=',
  '<=>',
  '>',
  '<',
  '>=',
  '<=',
  'like',
  'and',
  'or',
  'xor',
  '||',
  '&&',
  '|',
  '&',
  '<<',
  '>>',
  '^',
  '->',
  '->>',
]);
function render(e: Expr): string {
  switch (e.kind) {
    case 'literal':
      return e.value === null
        ? 'NULL'
        : typeof e.value === 'string'
          ? quote(e.value)
          : e.value instanceof Uint8Array
            ? "X'" + Buffer.from(e.value).toString('hex') + "'"
            : String(e.value);
    case 'decimal':
      return e.text;
    case 'field':
      return (e.table ? ident(e.table) + '.' : '') + ident(e.name);
    case 'case':
      return (
        'CASE ' +
        (e.operand ? render(e.operand) + ' ' : '') +
        e.branches.map(([a, b]) => 'WHEN ' + render(a) + ' THEN ' + render(b)).join(' ') +
        (e.otherwise ? ' ELSE ' + render(e.otherwise) : '') +
        ' END'
      );
    case 'call': {
      const { name } = e,
        args = e.args.map(render);
      if (infix.has(name)) return '(' + args.join(' ' + name.toUpperCase() + ' ') + ')';
      if (name.startsWith('unary')) return name.slice(5) + '(' + args[0] + ')';
      if (name.startsWith('is ')) return '(' + args[0] + ' ' + name.toUpperCase() + ')';
      if (name.startsWith('cast:')) return 'CAST(' + args[0] + ' AS ' + name.slice(5) + ')';
      if (name === 'between') return '(' + args[0] + ' BETWEEN ' + args[1] + ' AND ' + args[2] + ')';
      if (name === 'in') return '(' + args[0] + ' IN (' + args.slice(1).join(', ') + '))';
      if (name === 'not') return 'NOT (' + args[0] + ')';
      if (name === 'current_timestamp' && !args.length) return 'CURRENT_TIMESTAMP';
      return name.toUpperCase() + '(' + args.join(', ') + ')';
    }
    default:
      return unsupported('expression in table definition');
  }
}
function defaultText(ctx: Context, c: Column) {
  if (c.default?.kind === 'call' && ['current_timestamp', 'now'].includes(c.default.name))
    return 'CURRENT_TIMESTAMP';
  return c.default ? output(defaultFor(ctx, c)) : null;
}
export function show(ctx: Context, s: Extract<Statement, { kind: 'show' }>) {
  const db = s.database ?? s.name?.database ?? ctx.database;
  const match = (v: string) => !s.pattern || like(v, text(evaluate(ctx, s.pattern)));
  if (s.what === 'databases' || s.what === 'schemas')
    return result(
      [...ctx.catalog.keys(), 'information_schema']
        .sort()
        .filter(match)
        .map((k) => [k]),
      ['Database'],
    );
  if (s.what === 'tables')
    return result(
      [...database(ctx.catalog, db).keys()]
        .sort()
        .filter(match)
        .map((k) => (s.full ? [k, 'BASE TABLE'] : [k])),
      ['Tables_in_' + db, ...(s.full ? ['Table_type'] : [])],
    );
  if (s.what === 'variables')
    return result(
      [...ctx.variables].filter(([k]) => !k.startsWith('@') && match(k)).map(([k, v]) => [k, String(v)]),
      ['Variable_name', 'Value'],
    );
  if (s.what === 'warnings' || s.what === 'errors') return result([], ['Level', 'Code', 'Message']);
  if (!s.name) return unsupported('SHOW ' + s.what);
  const t = table(ctx, { database: db, table: s.name.table });
  if (['columns', 'fields'].includes(s.what)) {
    return result(
      t.columns
        .filter((c) => match(c.name))
        .map((c) => {
          const k = t.keys.find(
            (k) =>
              lower(k.columns[0]) === lower(c.name) ||
              (k.name === 'PRIMARY' && k.columns.includes(c.name)),
          );
          const d = defaultText(ctx, c);
          return [
            c.name,
            typeName(c),
            c.nullable ? 'YES' : 'NO',
            k?.name === 'PRIMARY' ? 'PRI' : k?.unique ? 'UNI' : k ? 'MUL' : '',
            d === null ? null : String(d),
            c.auto ? 'auto_increment' : c.onUpdate ? 'on update CURRENT_TIMESTAMP' : '',
          ];
        }),
      ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'],
    );
  }
  if (['index', 'indexes', 'keys'].includes(s.what))
    return result(
      t.keys.flatMap((k) =>
        k.columns.map((n, i) => [
          t.name,
          Number(!k.unique),
          k.name,
          i + 1,
          n,
          'A',
          t.rows.length,
          null,
          null,
          t.columns[indexOf(t.columns, n)].nullable ? 'YES' : '',
          'BTREE',
          '',
          '',
          'YES',
          null,
        ]),
      ),
      [
        'Table',
        'Non_unique',
        'Key_name',
        'Seq_in_index',
        'Column_name',
        'Collation',
        'Cardinality',
        'Sub_part',
        'Packed',
        'Null',
        'Index_type',
        'Comment',
        'Index_comment',
        'Visible',
        'Expression',
      ],
    );
  if (s.what === 'create table') {
    const defs = t.columns.map((c) => {
      const value = c.default ? ' DEFAULT ' + render(c.default) : c.nullable ? ' DEFAULT NULL' : '';
      return (
        ident(c.name) +
        ' ' +
        typeName(c) +
        (c.nullable ? '' : ' NOT NULL') +
        (c.auto ? ' AUTO_INCREMENT' : value) +
        (c.onUpdate ? ' ON UPDATE ' + render(c.onUpdate) : '')
      );
    });
    for (const k of t.keys)
      defs.push(
        (k.name === 'PRIMARY' ? 'PRIMARY KEY' : (k.unique ? 'UNIQUE ' : '') + 'KEY ' + ident(k.name)) +
          ' (' +
          k.columns.map(ident).join(',') +
          ')',
      );
    for (const fk of t.foreign)
      defs.push(
        'CONSTRAINT ' +
          ident(fk.name) +
          ' FOREIGN KEY (' +
          fk.columns.map(ident).join(',') +
          ') REFERENCES ' +
          (fk.target.database ? ident(fk.target.database) + '.' : '') +
          ident(fk.target.table) +
          ' (' +
          fk.references.map(ident).join(',') +
          ') ON DELETE ' +
          fk.onDelete.toUpperCase() +
          ' ON UPDATE ' +
          fk.onUpdate.toUpperCase(),
      );
    for (const check of t.checks) defs.push('CHECK (' + render(check) + ')');
    const next =
      t.sequence.next > 1n && t.columns.some((c) => c.auto) ? ' AUTO_INCREMENT=' + t.sequence.next : '';
    return result(
      [
        [
          t.name,
          'CREATE TABLE ' +
            ident(t.name) +
            ' (\n  ' +
            defs.join(',\n  ') +
            '\n) ENGINE=InnoDB' +
            next +
            ' DEFAULT CHARSET=utf8mb4',
        ],
      ],
      ['Table', 'Create Table'],
    );
  }
  return unsupported('SHOW ' + s.what);
}
