import { Decimal } from 'decimal.js';
import {
  Exact,
  fail,
  int,
  lower,
  unsupported,
  version,
  type Context,
  type Expr,
  type Row,
  type Scalar,
  type Select,
  type ResultSet,
  type Value,
} from './model.js';
import type { MySqlResultColumnDefinition } from 'mysql-protocol';
import { MySqlColumnFlag as F, MySqlColumnType as T, MySqlError } from 'mysql-protocol';
import { extractJson, jsonNumber, parseJson } from './json.js';

export type Scope = {
  fields: MySqlResultColumnDefinition[];
  row: Row;
  group?: Row[];
  windows?: Map<Expr, Scalar>;
  aliases?: Map<string, Scalar>;
  fallback?: (name: string) => ((scope: Scope) => Scalar) | undefined;
  inserted?: Row;
  outer?: Scope;
  select?: (stmt: Select, outer: Scope) => ResultSet;
};
export const empty: Scope = { fields: [], row: [] };
export function text(v: Scalar) {
  return v instanceof Uint8Array
    ? Buffer.from(v).toString()
    : Decimal.isDecimal(v)
      ? v.toFixed()
      : String(v);
}
export function numeric(v: Scalar): Decimal {
  if (Decimal.isDecimal(v)) return v;
  const s =
    text(v)
      .trim()
      .match(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i)?.[0] ?? '0';
  const n = new Exact(s);
  if (!n.isFinite() || Math.abs(n.e) > 1000) fail('ER_DATA_OUT_OF_RANGE', 'Numeric value out of range');
  return n;
}
export function truth(v: Scalar) {
  return v !== null && !numeric(v).isZero();
}
export function fold(s: string) {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}
export function compare(a: Scalar, b: Scalar): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (a instanceof Uint8Array || b instanceof Uint8Array)
    return Buffer.compare(
      a instanceof Uint8Array ? a : Buffer.from(text(a)),
      b instanceof Uint8Array ? b : Buffer.from(text(b)),
    );
  if (typeof a === 'string' && typeof b === 'string') {
    const x = fold(a),
      y = fold(b);
    return x === y ? 0 : x < y ? -1 : 1;
  }
  return numeric(a).cmp(numeric(b));
}
export function key(values: Scalar[]) {
  return JSON.stringify(
    values.map((v) =>
      v === null
        ? null
        : typeof v === 'string'
          ? 's' + fold(v)
          : v instanceof Uint8Array
            ? 'b' + Buffer.from(v).toString('base64')
            : 'n' + text(v),
    ),
  );
}
export function like(value: string, pattern: string) {
  const str = Array.from(fold(value)),
    tokens = Array.from(fold(pattern));
  let i = 0,
    j = 0,
    star = -1,
    retry = 0;
  while (i < str.length) {
    if (tokens[j] === '%') {
      star = j++;
      retry = i;
      continue;
    }
    const escaped = tokens[j] === '\\' && j + 1 < tokens.length;
    if ((!escaped && tokens[j] === '_') || tokens[j + Number(escaped)] === str[i]) {
      i++;
      j += 1 + Number(escaped);
      continue;
    }
    if (star < 0) return false;
    j = star + 1;
    i = ++retry;
  }
  while (tokens[j] === '%') j++;
  return j === tokens.length;
}
// A USING column remains available through its table qualifier.
export const qualifiedOnly = new WeakSet<MySqlResultColumnDefinition>();
export function typedValue(field: MySqlResultColumnDefinition, value: Value): Scalar {
  return value !== null && field.type === T.NewDecimal ? new Exact(text(value)) : value;
}
export function resolve(fields: Scope['fields'], name: string, table?: string) {
  let pos = -1;
  for (const [i, f] of fields.entries())
    if (
      (table || !qualifiedOnly.has(f)) &&
      lower(f.name) === lower(name) &&
      (!table || lower(f.table ?? '') === lower(table))
    ) {
      if (pos >= 0) fail('ER_NON_UNIQ_ERROR', "Column '" + name + "' is ambiguous");
      pos = i;
    }
  return pos;
}
const aggregates = new Set(['count', 'sum', 'avg', 'min', 'max', 'group_concat', 'json_arrayagg']);
// Resolve names before filtering. Evaluating a function to check its existence can
// change session state, and filtered rows never reach the evaluator.
const functions = new Set(
  `values default exists coalesce ifnull if in and or xor not like mod div between nullif
   version database schema connection_id user current_user last_insert_id row_count
   current_timestamp now utc_timestamp current_date curdate current_time curtime uuid
   concat_ws json_array json_object json_extract json_unquote json_valid
   abs round floor ceil ceiling greatest least concat lower lcase upper ucase trim
   length octet_length char_length character_length substring substr repeat replace
   hex unhex date year month day`.split(/\s+/),
);
export function children(e: Expr): Expr[] {
  return e.kind === 'window'
    ? [...e.partition, ...e.order.map((o) => o.expr), ...e.fn.args]
    : e.kind === 'call'
      ? e.args
      : e.kind === 'case'
        ? [
            ...(e.operand ? [e.operand] : []),
            ...e.branches.flat(),
            ...(e.otherwise ? [e.otherwise] : []),
          ]
        : [];
}
export function aggregateCall(e: Expr): boolean {
  return e.kind === 'call' && aggregates.has(e.name);
}
export function aggregate(e: Expr): boolean {
  return aggregateCall(e) || children(e).some(aggregate);
}
export function validate(e: Expr, scope: Scope, alias?: (name: string, table?: string) => boolean) {
  if (e.kind === 'field' && e.name !== '*' && !e.name.startsWith('@')) {
    if (alias?.(lower(e.name), e.table)) return;
    if (resolve(scope.fields, e.name, e.table) < 0) {
      if (!e.table && scope.fallback?.(lower(e.name))) return;
      if (scope.outer) return validate(e, scope.outer);
      fail('ER_BAD_FIELD_ERROR', "Unknown column '" + e.name + "'");
    }
  }
  if (
    e.kind === 'call' &&
    !aggregates.has(e.name) &&
    !functions.has(e.name) &&
    /^[\p{L}\p{N}_$]+$/u.test(e.name)
  )
    fail('ER_SP_DOES_NOT_EXIST', 'Unknown function ' + e.name);
  // Aggregate arguments and window definitions use input columns.
  const input = aggregateCall(e) || e.kind === 'window';
  for (const child of children(e)) validate(child, scope, input ? undefined : alias);
}
function constantPlaces(e: Expr): number | undefined {
  if (e.kind === 'literal' && typeof e.value === 'number') return e.value;
  if (e.kind !== 'call' || !e.args[0]) return;
  const a = constantPlaces(e.args[0]);
  if (a === undefined) return;
  if (e.name === 'unary-') return -a;
  if (!e.args[1]) return;
  const b = constantPlaces(e.args[1]);
  if (b === undefined) return;
  if (e.name === '+') return a + b;
  if (e.name === '-') return a - b;
  if (e.name === '*') return a * b;
}
export function scaleOf(e: Expr, fields: Scope['fields']): number | undefined {
  if (e.kind === 'decimal') return Math.min(30, e.text.split('.')[1].length);
  if (e.kind === 'field') {
    const field = fields[resolve(fields, e.name, e.table)];
    return field?.type === T.NewDecimal ? field.decimals : undefined;
  }
  if (e.kind === 'window')
    return ['lag', 'lead', 'first_value', 'last_value'].includes(e.fn.name) && e.fn.args[0]
      ? scaleOf(e.fn.args[0], fields)
      : scaleOf(e.fn, fields);
  if (e.kind !== 'call' || !e.args.length) return;
  const a = scaleOf(e.args[0], fields);
  if (e.name === 'round' && a !== undefined) {
    const places = e.args[1] ? constantPlaces(e.args[1]) : 0;
    // Bound parameters and per-row precisions keep the input column scale.
    return places === undefined ? a : Math.min(a, Math.max(0, Math.trunc(places)));
  }
  if (e.name === 'avg' || e.name === '/') return Math.min(30, (a ?? 0) + 4);
  if (['abs', 'unary-', 'unary+', 'sum', 'min', 'max'].includes(e.name)) return a;
  if (['+', '-', '*', '%', 'mod'].includes(e.name) && e.args[1]) {
    const b = scaleOf(e.args[1], fields);
    if (a !== undefined || b !== undefined)
      return Math.min(30, e.name === '*' ? (a ?? 0) + (b ?? 0) : Math.max(a ?? 0, b ?? 0));
  }
}
function arithmetic(op: string, a: Scalar, b: Scalar): Scalar {
  const x = numeric(a),
    y = numeric(b);
  if (y.isZero() && ['/', 'div', 'mod', '%'].includes(op)) return null;
  const n =
    op === '+'
      ? x.plus(y)
      : op === '-'
        ? x.minus(y)
        : op === '*'
          ? x.mul(y)
          : op === '/'
            ? x.div(y)
            : op === 'div'
              ? x.divToInt(y)
              : x.mod(y);
  if (op === 'div' || (op !== '/' && !Decimal.isDecimal(a) && !Decimal.isDecimal(b) && n.isInteger()))
    return int(BigInt(n.toFixed()));
  return n;
}
const jsonFunctions = new Set(['json_array', 'json_object', 'json_arrayagg', 'json_extract', '->']);
const predicates = new Set([
  '=',
  '!=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  '<=>',
  'in',
  'between',
  'exists',
  'like',
  'is true',
  'is false',
  'is null',
  'is unknown',
  'and',
  '&&',
  'or',
  '||',
  'xor',
  'not',
  'unary!',
  'json_valid',
]);
export function returnsJson(e: Expr, fields: Scope['fields'] = []): boolean {
  if (e.kind === 'field') return fields[resolve(fields, e.name, e.table)]?.type === T.Json;
  if (e.kind === 'query' && e.select.projections.length === 1 && !e.select.union)
    return returnsJson(e.select.projections[0].expr);
  if (e.kind !== 'call') return false;
  if (jsonFunctions.has(e.name)) return true;
  if (!['coalesce', 'ifnull', 'if'].includes(e.name)) return false;
  const choices = e.args
    .slice(e.name === 'if' ? 1 : 0)
    .filter((arg) => arg.kind !== 'literal' || arg.value !== null);
  return choices.length > 0 && choices.every((arg) => returnsJson(arg, fields));
}
function jsonValue(v: Scalar, e: Expr, fields: Scope['fields']) {
  if (v === null) return null;
  if ((e.kind === 'literal' && e.boolean) || (e.kind === 'call' && predicates.has(e.name)))
    return Boolean(v);
  if (typeof v === 'bigint') return jsonNumber(String(v));
  if (Decimal.isDecimal(v)) return jsonNumber(v.toFixed(scaleOf(e, fields) ?? v.dp()));
  if (typeof v === 'string' && returnsJson(e, fields)) return parseJson(v);
  return v;
}
function aggregateValue(
  ctx: Context,
  scope: Scope,
  fn: string,
  args: Expr[],
  distinct?: boolean,
): Scalar {
  const rows = scope.group ?? fail('ER_INVALID_GROUP_FUNC_USE', 'Invalid use of group function');
  if (args.length !== 1) fail('ER_WRONG_ARGUMENTS', 'Expected one argument to ' + fn);
  if (fn === 'count' && args[0].kind === 'field' && args[0].name === '*') return rows.length;
  const seen = new Set<string>();
  const values: Scalar[] = [];
  for (const row of rows) {
    const v = evaluate(ctx, args[0], { ...scope, row, group: undefined, aliases: undefined });
    if (v === null && fn !== 'json_arrayagg') continue;
    if (distinct) {
      const k = key([v]);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    values.push(v);
  }
  if (fn === 'count') return values.length;
  if (!values.length) return null;
  if (fn === 'group_concat') return values.map(text).join(',');
  if (fn === 'json_arrayagg')
    return JSON.stringify(values.map((v) => jsonValue(v, args[0], scope.fields)));
  if (fn === 'max' || fn === 'min')
    return values.reduce((a, b) => (compare(a, b) * (fn === 'max' ? 1 : -1) > 0 ? a : b));
  const sum = values.reduce<Decimal>((sum, v) => sum.plus(numeric(v)), new Exact(0));
  const field =
    args[0].kind === 'field'
      ? scope.fields[resolve(scope.fields, args[0].name, args[0].table)]
      : undefined;
  if (field?.type === T.Double || field?.type === T.Float)
    return sum.toNumber() / (fn === 'avg' ? values.length : 1);
  const scale = scaleOf(args[0], scope.fields) ?? sum.dp();
  return fn === 'avg' ? sum.div(values.length).toDecimalPlaces(Math.min(30, scale + 4)) : sum;
}
export function evaluate(ctx: Context, e: Expr, scope: Scope = empty): Scalar {
  const ev = (x: Expr) => evaluate(ctx, x, scope);
  switch (e.kind) {
    case 'window':
      if (!scope.windows?.has(e))
        return fail('ER_INVALID_GROUP_FUNC_USE', 'Invalid use of window function');
      return scope.windows.get(e)!;
    case 'literal':
      return e.value;
    case 'decimal':
      return new Exact(e.text);
    case 'parameter':
      return ctx.params[e.index];
    case 'field': {
      const name = lower(e.name);
      if (name.startsWith('@')) {
        const k = name.replace(/^@@/, '');
        if (!ctx.variables.has(k) && name.startsWith('@@'))
          fail('ER_UNKNOWN_SYSTEM_VARIABLE', 'Unknown system variable ' + k);
        return ctx.variables.get(k) ?? null;
      }
      if (!e.table && scope.aliases?.has(name)) return scope.aliases.get(name)!;
      const i = resolve(scope.fields, e.name, e.table);
      if (i < 0) {
        const fallback = !e.table && scope.fallback?.(name);
        if (fallback) return fallback(scope);
        if (scope.outer) return evaluate(ctx, e, scope.outer);
        return fail('ER_BAD_FIELD_ERROR', "Unknown column '" + e.name + "'");
      }
      return typedValue(scope.fields[i], scope.row[i] ?? null);
    }
    case 'case': {
      const operand = e.operand ? ev(e.operand) : undefined;
      for (const [when, then] of e.branches) {
        const value = ev(when);
        if (
          operand === undefined
            ? truth(value)
            : value !== null && operand !== null && !compare(operand, value)
        )
          return ev(then);
      }
      return e.otherwise ? ev(e.otherwise) : null;
    }
    case 'query': {
      const r = scope.select?.(e.select, scope) ?? unsupported('subquery here');
      if (r.rows.length > 1) fail('ER_SUBQUERY_NO_1_ROW', 'Subquery returns more than 1 row');
      if (r.columns.length !== 1) fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', 'Expected one column');
      return r.rows[0]?.[0] ?? null;
    }
  }
  const { name: fn, args } = e;
  if (aggregates.has(fn)) return aggregateValue(ctx, scope, fn, args, e.distinct);
  if (fn === 'values' && scope.inserted && args[0]?.kind === 'field')
    return evaluate(ctx, args[0], { ...scope, row: scope.inserted });
  if (fn === 'exists' && args[0]?.kind === 'query')
    return Number(!!scope.select?.(args[0].select, scope).rows.length);
  if (fn === 'coalesce' || fn === 'ifnull') {
    for (const x of args) {
      const v = ev(x);
      if (v !== null) return v;
    }
    return null;
  }
  if (fn === 'if' && args.length === 3) return ev(truth(ev(args[0])) ? args[1] : args[2]);
  const a = args.length ? ev(args[0]) : null;
  if (fn === 'in') {
    const vals: Scalar[] = [];
    for (const x of args.slice(1)) {
      if (x.kind === 'query') {
        const r = scope.select?.(x.select, scope) ?? unsupported('subquery here');
        if (r.columns.length !== 1) fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', 'Expected one column');
        for (const row of r.rows) vals.push(row[0]);
      } else vals.push(ev(x));
    }
    if (!vals.length) return 0;
    return a === null
      ? null
      : vals.some((v) => v !== null && !compare(a, v))
        ? 1
        : vals.includes(null)
          ? null
          : 0;
  }
  if ((fn === 'and' || fn === '&&') && a !== null && !truth(a)) return 0;
  if ((fn === 'or' || fn === '||') && truth(a)) return 1;
  const values = args.length ? [a, ...args.slice(1).map(ev)] : [],
    b = values[1] ?? null,
    c = values[2] ?? null;
  switch (fn) {
    case 'and':
    case '&&':
      return b !== null && !truth(b) ? 0 : a === null || b === null ? null : 1;
    case 'or':
    case '||':
      return truth(b) ? 1 : a === null || b === null ? null : 0;
    case 'is null':
    case 'is unknown':
      return Number(a === null);
    case 'is true':
      return Number(truth(a));
    case 'is false':
      return Number(a !== null && !truth(a));
    case '<=>':
      return Number(!compare(a, b));
    case 'nullif':
      return compare(a, b) === 0 ? null : a;
    case 'version':
      return version;
    case 'database':
    case 'schema':
      return ctx.database || null;
    case 'connection_id':
      return ctx.id;
    case 'user':
    case 'current_user':
      return ctx.user + '@localhost';
    case 'last_insert_id':
      if (args.length) ctx.lastId = int(BigInt(numeric(a).trunc().toFixed()));
      return ctx.lastId;
    case 'row_count':
      return ctx.rowCount;
    case 'current_timestamp':
    case 'now':
    case 'utc_timestamp':
      return ctx.now.slice(0, 19 + (a ? 1 + Math.min(6, Number(a)) : 0));
    case 'current_date':
    case 'curdate':
      return ctx.now.slice(0, 10);
    case 'current_time':
    case 'curtime':
      return ctx.now.slice(11, 19);
    case 'uuid':
      return crypto.randomUUID();
    case 'concat_ws':
      return a === null
        ? null
        : values
            .slice(1)
            .filter((x) => x !== null)
            .map(text)
            .join(text(a));
    case 'json_array':
      return JSON.stringify(values.map((v, i) => jsonValue(v, args[i], scope.fields)));
    case 'json_object': {
      if (values.length % 2) fail('ER_WRONG_ARGUMENTS', 'Expected key-value pairs');
      const pairs = [];
      for (let i = 0; i < values.length; i += 2) {
        if (values[i] === null)
          throw new MySqlError('JSON object keys must be non-null', { errno: 3158, sqlState: '22032' });
        pairs.push([text(values[i]), jsonValue(values[i + 1], args[i + 1], scope.fields)]);
      }
      return JSON.stringify(Object.fromEntries(pairs));
    }
    case 'between':
      if (a === null) return null;
      if ((b !== null && compare(a, b) < 0) || (c !== null && compare(a, c) > 0)) return 0;
      return b === null || c === null ? null : 1;
  }
  if (values.includes(null)) return null;
  switch (fn) {
    case '=':
      return Number(!compare(a, b));
    case '!=':
    case '<>':
      return Number(!!compare(a, b));
    case '<':
      return Number(compare(a, b) < 0);
    case '>':
      return Number(compare(a, b) > 0);
    case '<=':
      return Number(compare(a, b) <= 0);
    case '>=':
      return Number(compare(a, b) >= 0);
    case 'like':
      return Number(like(text(a), text(b)));
    case 'xor':
      return Number(truth(a) !== truth(b));
    case 'not':
    case 'unary!':
      return Number(!truth(a));
    case 'unary-':
      return arithmetic('-', 0, a);
    case 'unary+':
      return a;
    case 'unary~':
      return int(BigInt.asUintN(64, ~BigInt(text(a))));
    case '&':
    case '|':
    case '^':
    case '<<':
    case '>>': {
      const x = BigInt.asUintN(64, BigInt(text(a))),
        y = BigInt.asUintN(64, BigInt(text(b)));
      return int(
        BigInt.asUintN(
          64,
          fn === '&'
            ? x & y
            : fn === '|'
              ? x | y
              : fn === '^'
                ? x ^ y
                : y >= 64n
                  ? 0n
                  : fn === '<<'
                    ? x << y
                    : x >> y,
        ),
      );
    }
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
    case 'mod':
    case 'div':
      return arithmetic(fn, a, b);
    case 'abs':
      return compare(a, 0) < 0 ? arithmetic('-', 0, a) : a;
    case 'round': {
      const dp = Math.max(-80, Math.min(80, Math.trunc(Number(b))));
      const factor = new Exact(10).pow(dp);
      const rounded = numeric(a).mul(factor).round().div(factor);
      if (Decimal.isDecimal(a)) return rounded;
      if (!rounded.isInteger()) return rounded.toNumber();
      const whole = BigInt(rounded.toFixed());
      if (typeof a === 'bigint') {
        const arg = args[0];
        const field =
          arg.kind === 'field' ? scope.fields[resolve(scope.fields, arg.name, arg.table)] : undefined;
        const unsigned = a > 0x7fff_ffff_ffff_ffffn || !!((field?.flags ?? 0) & F.Unsigned);
        if (a > 0xffff_ffff_ffff_ffffn || a < -(1n << 63n)) return rounded;
        if (whole !== (unsigned ? BigInt.asUintN(64, whole) : BigInt.asIntN(64, whole)))
          fail('ER_DATA_OUT_OF_RANGE', 'ROUND result exceeds the integer range');
      }
      return int(whole);
    }
    case 'floor':
    case 'ceil':
    case 'ceiling': {
      const n = numeric(a);
      const whole = fn === 'floor' ? n.floor() : n.ceil();
      // Wide DECIMAL inputs need a decimal result on the binary protocol.
      if (Decimal.isDecimal(a) && n.e >= 17) return whole;
      if (typeof a === 'number' && !Number.isSafeInteger(a) && Math.abs(a) > Number.MAX_SAFE_INTEGER)
        return whole.toNumber();
      return int(BigInt(whole.toFixed()));
    }
    case 'greatest':
    case 'least':
      return values.reduce((x, y) => (compare(x, y) * (fn === 'least' ? -1 : 1) > 0 ? x : y));
    case 'concat':
      return values.map(text).join('');
    case 'lower':
    case 'lcase':
      return lower(text(a));
    case 'upper':
    case 'ucase':
      return text(a).toUpperCase();
    case 'trim':
      return text(a).trim();
    case 'length':
    case 'octet_length':
      return a instanceof Uint8Array ? a.length : Buffer.byteLength(text(a));
    case 'char_length':
    case 'character_length':
      return Array.from(text(a)).length;
    case 'substring':
    case 'substr': {
      const start = Number(b);
      if (!start) return '';
      const chars = Array.from(text(a)).slice(start > 0 ? start - 1 : start);
      return (c === null ? chars : chars.slice(0, Math.max(0, Number(c)))).join('');
    }
    case 'repeat': {
      const count = Math.max(0, Math.round(Number(b))),
        s = text(a);
      if (!s || !count) return '';
      if (Buffer.byteLength(s) * count > Number(ctx.variables.get('max_allowed_packet'))) return null;
      return s.repeat(count);
    }
    case 'replace':
      return text(a).split(text(b)).join(text(c));
    case 'hex':
      return (
        typeof a === 'number' || typeof a === 'bigint'
          ? a.toString(16)
          : Buffer.from(a instanceof Uint8Array ? a : text(a)).toString('hex')
      ).toUpperCase();
    case 'unhex':
      return Buffer.from(text(a), 'hex');
    case '->':
    case '->>':
    case 'json_extract':
      return extractJson(text(a), values.slice(1).map(text), fn === '->>');
    case 'json_unquote': {
      const s = text(a);
      return s.startsWith('"') ? String(parseJson(s)) : s;
    }
    case 'json_valid':
      try {
        parseJson(text(a));
        return 1;
      } catch {
        return 0;
      }
    case 'date':
      return text(a).slice(0, 10);
    case 'year':
      return +text(a).slice(0, 4);
    case 'month':
      return +text(a).slice(5, 7);
    case 'day':
      return +text(a).slice(8, 10);
    case 'cast:char':
      return text(a);
    case 'cast:decimal':
      return numeric(a);
    case 'cast:signed':
    case 'cast:unsigned': {
      const n = BigInt(numeric(a).round().toFixed());
      return int(fn === 'cast:signed' ? n : BigInt.asUintN(64, n));
    }
    default:
      return fail('ER_SP_DOES_NOT_EXIST', 'Unknown function ' + fn);
  }
}
