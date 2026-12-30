import { MySqlError, MySqlServerStatus as Status } from 'mysql-protocol';
import {
  database,
  indexOf,
  type Table,
  type Row,
  fail,
  lower,
  output,
  result,
  table,
  unsupported,
  variables,
  type Catalog,
  type Context,
  type Parameter,
  type ResultSet,
  type Statement,
  type Value,
} from './model.js';
import { access } from './access.js';
import { parse } from './parser.js';
import { ddl, metadata, show, foreignCheck, checkRows } from './schema.js';
import { evaluate, text, key } from './expressions.js';
import { select } from './select.js';
import { insert, mutate } from './mutations.js';
import type { Storage } from './storage.js';

export type QueryResult<R = Record<string, Value>> = Omit<ResultSet, 'rows'> & { rows: R[] };
export interface PreparedStatement<R = Record<string, Value>> {
  readonly parameterCount: number;
  query(parameters?: readonly Parameter[]): QueryResult<R>;
  queryArray(parameters?: readonly Parameter[]): ResultSet;
}
function objects<R>(r: ResultSet): QueryResult<R> {
  const names = new Set<string>();
  for (const { name } of r.columns) {
    if (names.has(name))
      fail(
        'ER_DUP_FIELDNAME',
        `Duplicate result column "${name}". Use AS or read by position with queryArray().`,
      );
    names.add(name);
  }
  return {
    ...r,
    rows: r.rows.map((row) => {
      const object: Record<string, Value> = {};
      for (let i = 0; i < r.columns.length; i++) {
        const name = r.columns[i].name;
        if (name === '__proto__') {
          Object.defineProperty(object, name, {
            value: row[i],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else object[name] = row[i];
      }
      return object as R;
    }),
  };
}
function parameter(p: Parameter): Value {
  if (p === null || typeof p === 'string' || typeof p === 'bigint') return p;
  if (typeof p === 'number' && Number.isFinite(p)) return p;
  if (typeof p === 'boolean') return Number(p);
  if (p instanceof Uint8Array) return Buffer.from(p);
  if (p instanceof Date && Number.isFinite(+p)) return p.toISOString().slice(0, 23).replace('T', ' ');
  return fail('ER_WRONG_ARGUMENTS', 'Invalid SQL parameter');
}
function clone(catalog: Catalog): Catalog {
  return new Map([...catalog].map(([db, tables]) => [db, new Map(tables)]));
}
function conflict(): never {
  return fail('ER_LOCK_DEADLOCK', 'Concurrent write. Retry the transaction.');
}

// Unchanged rows keep their identity across snapshots. A replacement, even one
// with identical values, is a write. DDL and TRUNCATE replace the table lineage.
function mergeRows(base: Table, staged: Table, latest: Table, ctx: Context, db: string) {
  const primary = base.keys.find((k) => k.name === 'PRIMARY');
  if (!primary || base.columns !== latest.columns || base.sequence !== latest.sequence) conflict();
  const positions = primary.columns.map((n) => indexOf(base.columns, n));
  const id = (row: Row) => key(positions.map((i) => row[i]));
  const live = new Map(latest.rows.map((r) => [id(r), r]));
  const writes = new Map(staged.rows.map((r) => [id(r), r]));
  for (const before of base.rows) {
    const k = id(before);
    const after = writes.get(k);
    writes.delete(k);
    if (before === after) continue;
    if (live.get(k) !== before) conflict();
    if (after) live.set(k, after);
    else live.delete(k);
  }
  for (const [k, added] of writes) {
    if (live.has(k)) conflict();
    live.set(k, added);
  }
  const merged = { ...latest, rows: [...live.values()] };
  try {
    // Two otherwise disjoint changes may introduce the same secondary key.
    checkRows(ctx, merged, db);
  } catch (error) {
    if (error instanceof MySqlError) conflict();
    throw error;
  }
  return merged;
}
type Transaction = { base: Catalog; current: Catalog; points: Map<string, Catalog> };
const ddlKinds = new Set(['createDatabase', 'dropDatabase', 'create', 'drop', 'truncate', 'alter']);
export class Engine {
  state: Catalog;
  closed = false;
  private failed = false;
  private id = 0;
  constructor(
    readonly storage?: Storage,
    initial = 'test',
  ) {
    const saved = storage?.read();
    this.state = saved ?? new Map([[initial, new Map()]]);
    if (!saved) storage?.write(this.state);
  }
  nextId() {
    return ++this.id;
  }
  check() {
    if (this.closed || this.failed)
      throw new Error(
        this.closed ? 'Database is closed' : 'Storage failed. Reopen the database before continuing.',
      );
  }
  commit(base: Catalog, current: Catalog, ctx: Context) {
    if (current === base) return;
    if (base !== this.state) {
      // Build the complete candidate snapshot before publishing any of its writes.
      const merged = clone(this.state);
      for (const [db, tables] of current)
        for (const [name, t] of tables) {
          const previous = base.get(db)?.get(name);
          if (previous === t) continue;
          const latest = merged.get(db)?.get(name);
          if (!previous || !latest) conflict();
          merged.get(db)!.set(name, latest === previous ? t : mergeRows(previous, t, latest, ctx, db));
        }
      try {
        foreignCheck({ ...ctx, catalog: merged });
      } catch {
        fail('ER_LOCK_DEADLOCK', 'Concurrent foreign key change. Retry the transaction.');
      }
      current = merged;
    }
    try {
      this.storage?.write(current);
    } catch (e) {
      this.failed = true;
      throw e;
    }
    this.state = current;
  }
}
export class Session {
  #engine: Engine;
  #ctx: Context;
  #tx?: Transaction;
  #closed = false;
  #managed = false;
  constructor(engine: Engine, db: string, user = 'root', id = engine.nextId()) {
    this.#engine = engine;
    if (db) database(engine.state, db);
    this.#ctx = {
      catalog: engine.state,
      database: db,
      user,
      id,
      params: [],
      now: '',
      lastId: 0,
      rowCount: 0,
      variables: new Map(Object.entries(variables)),
      foundRows: false,
    };
  }
  get database() {
    return this.#ctx.database;
  }
  get inTransaction() {
    return !!this.#tx;
  }
  get status() {
    return (
      (this.#tx ? Status.InTransaction : 0) |
      (this.#ctx.variables.get('autocommit') ? Status.AutoCommit : 0)
    );
  }
  #check() {
    this.#engine.check();
    if (this.#closed) throw new Error('Session is closed');
  }
  #begin() {
    const base = this.#engine.state;
    this.#tx = { base, current: base, points: new Map() };
  }
  #commit() {
    const tx = this.#tx;
    if (!tx) return;
    this.#tx = undefined;
    this.#engine.commit(tx.base, tx.current, this.#ctx);
  }
  #set(s: Extract<Statement, { kind: 'set' }>) {
    const ctx = this.#ctx,
      vars = new Map(ctx.variables);
    for (const [raw, expr] of s.assignments) {
      const name = lower(raw).replace(/^@@/, '');
      if (!name.startsWith('@') && !vars.has(name))
        fail('ER_UNKNOWN_SYSTEM_VARIABLE', 'Unknown system variable ' + name);
      let v =
        expr.kind === 'field' && ['off', 'on'].includes(lower(expr.name))
          ? lower(expr.name)
          : output(evaluate({ ...ctx, variables: vars }, expr));
      if (name === 'autocommit' || name === 'foreign_key_checks') {
        if (!['0', '1', 'off', 'on'].includes(lower(text(v))))
          fail('ER_WRONG_VALUE_FOR_VAR', 'Invalid value for ' + name);
        v = Number(['1', 'on'].includes(lower(text(v))));
        if (name === 'autocommit' && this.#managed)
          unsupported('autocommit inside transaction callback');
      } else if (!name.startsWith('@')) {
        if (name.startsWith('character_set_')) {
          if (!['utf8mb4', 'utf8', 'utf8mb3'].includes(lower(text(v))))
            unsupported('character set ' + text(v));
        } else if (name === 'collation_connection') {
          if (
            ![
              'utf8mb4_general_ci',
              'utf8mb4_0900_ai_ci',
              'utf8_general_ci',
              'utf8mb3_general_ci',
            ].includes(lower(text(v)))
          )
            unsupported('collation ' + text(v));
        } else if (name === 'time_zone') {
          if (!['+00:00', 'UTC'].includes(text(v))) unsupported('time zone ' + text(v));
        } else if (v !== vars.get(name)) unsupported('SET ' + name);
      }
      vars.set(name, v);
    }
    if (!ctx.variables.get('autocommit') && vars.get('autocommit')) this.#commit();
    ctx.variables = vars;
    return result();
  }
  #execute(s: Statement): ResultSet {
    const ctx = this.#ctx;
    ctx.catalog = this.#tx?.current ?? this.#engine.state;
    ctx.now = new Date().toISOString().slice(0, 23).replace('T', ' ') + '000';
    if (this.#managed && (ddlKinds.has(s.kind) || ['begin', 'commit', 'rollback'].includes(s.kind)))
      unsupported('transaction control or DDL inside transaction callback');
    switch (s.kind) {
      case 'begin':
        this.#commit();
        this.#begin();
        return result();
      case 'commit':
        this.#commit();
        return result();
      case 'rollback':
        this.#tx = undefined;
        return result();
      case 'savepoint':
      case 'release':
      case 'rollbackTo': {
        if (!this.#tx && !ctx.variables.get('autocommit')) this.#begin();
        const tx = this.#tx,
          k = lower(s.name);
        if (s.kind === 'savepoint') {
          tx?.points.delete(k);
          tx?.points.set(k, tx.current);
          return result();
        }
        const saved = tx?.points.get(k);
        if (!tx || !saved)
          throw new MySqlError('SAVEPOINT ' + s.name + ' does not exist', {
            errno: 1305,
            sqlState: '42000',
          });
        if (s.kind === 'release') tx.points.delete(k);
        else {
          tx.current = saved;
          let drop = false;
          for (const point of tx.points.keys()) {
            if (drop) tx.points.delete(point);
            if (point === k) drop = true;
          }
        }
        return result();
      }
      case 'use':
        database(ctx.catalog, s.database);
        ctx.database = s.database;
        return result();
      case 'show':
        return show(ctx, s);
      case 'set':
        return this.#set(s);
      case 'explain': {
        select(ctx, s.select, undefined, undefined, true);
        return result(
          s.select.sources.map((source, i) => {
            const t =
              'table' in source.source &&
              !s.select.ctes?.length &&
              source.source.database !== 'information_schema'
                ? table(ctx, source.source)
                : undefined;
            const plan =
              t && s.select.sources.length === 1
                ? access(ctx, t, metadata(t, ctx.database, source.alias), s.select.where)
                : undefined;
            return [
              i + 1,
              'SIMPLE',
              source.alias,
              plan?.type ?? 'ALL',
              plan?.name ?? null,
              plan?.rows.length ?? t?.rows.length ?? null,
              s.select.where ? 'Using where' : '',
            ];
          }),
          ['id', 'select_type', 'table', 'type', 'key', 'rows', 'Extra'],
        );
      }
    }
    const isDDL = ddlKinds.has(s.kind);
    if (isDDL) {
      this.#commit();
      ctx.catalog = this.#engine.state;
    } else if (!this.#tx && !ctx.variables.get('autocommit')) this.#begin();
    if (s.kind === 'select') return select(ctx, s);
    const working = clone(ctx.catalog),
      next = { ...ctx, catalog: working };
    const r =
      s.kind === 'insert'
        ? insert(next, s)
        : s.kind === 'update' || s.kind === 'delete'
          ? mutate(next, s)
          : ddl(next, s);
    if (this.#tx) this.#tx.current = working;
    else this.#engine.commit(ctx.catalog, working, next);
    this.#ctx = next;
    return r;
  }
  /** Execute one statement and preserve duplicate column names by position. */
  queryArray(sql: string, parameters: readonly Parameter[] = []) {
    return this.run(sql, parameters, false)[0];
  }
  query<R = Record<string, Value>>(sql: string, parameters: readonly Parameter[] = []): QueryResult<R> {
    return objects<R>(this.queryArray(sql, parameters));
  }
  /** Parse once and bind fresh parameter values on each execution. */
  prepare<R = Record<string, Value>>(sql: string): PreparedStatement<R> {
    this.#check();
    const parsed = parse(sql);
    if (parsed.statements.length !== 1) fail('ER_PARSE_ERROR', 'Expected one statement');
    if (ddlKinds.has(parsed.statements[0].kind)) unsupported('prepared schema changes');
    const queryArray = (params: readonly Parameter[] = []) => this.#run(parsed, params, false, false)[0];
    return {
      parameterCount: parsed.count,
      queryArray,
      query: (params) => objects<R>(queryArray(params)),
    };
  }
  exec(sql: string): ResultSet[] {
    return this.run(sql, [], true);
  }
  /** @internal */
  run(sql: string, parameters: readonly Parameter[], multi: boolean, foundRows = false): ResultSet[] {
    this.#check();
    return this.#run(parse(sql), parameters, multi, foundRows);
  }
  #run(
    { statements, count }: ReturnType<typeof parse>,
    parameters: readonly Parameter[],
    multi: boolean,
    foundRows: boolean,
  ) {
    this.#check();
    if (!multi && statements.length !== 1) fail('ER_PARSE_ERROR', 'Expected one statement');
    if (count && statements.some((s) => ddlKinds.has(s.kind)))
      unsupported('parameters in schema definitions');
    if (count !== parameters.length)
      fail('ER_WRONG_ARGUMENTS', `Expected ${count} parameters, got ${parameters.length}`);
    this.#ctx.params = parameters.map(parameter);
    this.#ctx.foundRows = foundRows;
    try {
      return statements.map((s) => {
        const r = this.#execute(s);
        this.#ctx.rowCount = r.columns.length ? -1 : r.affectedRows;
        r.statusFlags = this.status;
        r.rows = r.rows.map((row) => row.map((v) => (v instanceof Uint8Array ? Buffer.from(v) : v)));
        return r;
      });
    } finally {
      this.#ctx.params = [];
      this.#ctx.catalog = this.#engine.state;
    }
  }
  /** @internal */
  describe(sql: string) {
    this.#check();
    const { statements, count } = parse(sql);
    if (statements.length !== 1) fail('ER_PARSE_ERROR', 'Expected one statement');
    const s = statements[0];
    const ctx = {
      ...this.#ctx,
      catalog: this.#tx?.current ?? this.#engine.state,
      params: Array(count).fill(null),
      preparing: true,
    };
    return {
      count,
      columns: s.kind === 'select' ? select(ctx, s, undefined, undefined, true).columns : [],
    };
  }
  /** @internal */
  selectDatabase(name: string) {
    this.#check();
    database(this.#tx?.current ?? this.#engine.state, name);
    this.#ctx.database = name;
  }
  /** @internal */
  fields(name: string) {
    const ctx = { ...this.#ctx, catalog: this.#tx?.current ?? this.#engine.state };
    return metadata(table(ctx, { table: name }), ctx.database);
  }
  /** @internal */
  async managed<T>(fn: (session: Session) => T | Promise<T>) {
    this.#check();
    this.#begin();
    this.#managed = true;
    try {
      const value = await fn(this);
      this.#check();
      this.#commit();
      return value;
    } finally {
      this.#managed = false;
      this.close();
    }
  }
  close() {
    this.#closed = true;
    this.#tx = undefined;
    this.#ctx.catalog = new Map();
  }
  [Symbol.dispose]() {
    this.close();
  }
}
