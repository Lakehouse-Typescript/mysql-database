import {
  call,
  fail,
  field,
  int,
  lower,
  unsupported,
  type Alter,
  type Assignments,
  type Column,
  type Expr,
  type Filter,
  type Foreign,
  type Key,
  type Name,
  type Order,
  type Projection,
  type Schema,
  type Select,
  type Source,
  type Statement,
} from './model.js';

type Token = {
  kind: 'word' | 'quoted' | 'text' | 'number' | 'symbol' | 'end';
  text: string;
  start: number;
  end: number;
};
const escapes: Record<string, string> = {
  '0': '\0',
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  Z: '\x1a',
  '%': '\\%',
  _: '\\_',
};
function syntax(at: number, message: string): never {
  return fail('ER_PARSE_ERROR', message + ' at position ' + (at + 1));
}
function tokenize(sql: string) {
  const tokens: Token[] = [];
  const word = /[\p{L}_$@][\p{L}\p{N}_$@]*/uy;
  const number = /(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
  let i = 0;
  while (i < sql.length) {
    const start = i,
      c = sql[i++];
    if (/\s/.test(c)) continue;
    if (c === '#' || (c === '-' && sql[i] === '-' && /\s/.test(sql[i + 1]))) {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && sql[i] === '*') {
      const end = sql.indexOf('*/', i + 1);
      if (end < 0) syntax(start, 'Unterminated comment');
      if (sql[i + 1] === '!') unsupported('executable comments');
      i = end + 2;
      continue;
    }
    if (c === '`' || c === "'" || c === '"') {
      let text = '',
        closed = false;
      while (i < sql.length) {
        let x = sql[i++];
        if (x === c) {
          if (sql[i] === c) i++;
          else {
            closed = true;
            break;
          }
        } else if (x === '\\' && c !== '`' && i < sql.length) {
          x = sql[i++];
          x = escapes[x] ?? x;
        }
        text += x;
      }
      if (!closed) syntax(start, 'Unterminated quote');
      tokens.push({ kind: c === '`' ? 'quoted' : 'text', text, start, end: i });
      continue;
    }
    word.lastIndex = number.lastIndex = start;
    const n = number.exec(sql),
      w = n ? null : word.exec(sql);
    const text =
      n?.[0] ??
      w?.[0] ??
      ['<=>', '->>', '>=', '<=', '!=', '<>', ':=', '||', '&&', '->', '<<', '>>'].find((x) =>
        sql.startsWith(x, start),
      ) ??
      c;
    i = start + text.length;
    tokens.push({ kind: n ? 'number' : w ? 'word' : 'symbol', text, start, end: i });
  }
  tokens.push({ kind: 'end', text: '', start: i, end: i });
  return tokens;
}
const precedence: Record<string, number> = {
  or: 1,
  '||': 1,
  xor: 2,
  and: 3,
  '&&': 3,
  '=': 4,
  '<>': 4,
  '!=': 4,
  '<=>': 4,
  '<': 4,
  '>': 4,
  '<=': 4,
  '>=': 4,
  is: 4,
  between: 4,
  like: 4,
  in: 4,
  '|': 5,
  '&': 6,
  '<<': 7,
  '>>': 7,
  '+': 8,
  '-': 8,
  '*': 9,
  '/': 9,
  '%': 9,
  mod: 9,
  div: 9,
  '^': 10,
  '->': 12,
  '->>': 12,
};
const reserved = new Set(
  'from where group having order limit offset join inner left right outer cross on using union set for into values as asc desc returning lock window natural straight_join'.split(
    ' ',
  ),
);
const aliases = new Map(
  Object.entries({
    integer: 'int',
    serial: 'bigint',
    bool: 'tinyint',
    boolean: 'tinyint',
    numeric: 'decimal',
    dec: 'decimal',
    real: 'double',
    character: 'char',
  }),
);
const types = new Set(
  'tinyint smallint mediumint int bigint decimal float double char varchar text tinytext mediumtext longtext binary varbinary blob tinyblob mediumblob longblob json date time datetime timestamp year enum'.split(
    ' ',
  ),
);

class Parser {
  private i = 0;
  private tokens: Token[];
  count = 0;
  constructor(private sql: string) {
    this.tokens = tokenize(sql);
  }
  get token() {
    return this.tokens[this.i];
  }
  get key(): string {
    const t = this.token;
    return t.kind === 'word' ? lower(t.text) : t.kind === 'symbol' ? t.text : '';
  }
  get end() {
    return this.token.kind === 'end';
  }
  error(message: string): never {
    return syntax(this.token.start, message + ' near ' + JSON.stringify(this.token.text));
  }
  take(): string {
    if (this.end) this.error('Unexpected end of SQL');
    return this.tokens[this.i++].text;
  }
  eat(s: string) {
    if (this.key !== s) return false;
    this.take();
    return true;
  }
  require(s: string) {
    if (!this.eat(s)) this.error('Expected ' + s);
  }
  id() {
    if (!['quoted', 'word'].includes(this.token.kind)) this.error('Expected identifier');
    return this.take();
  }
  name(): Name {
    const first = this.id();
    return this.eat('.') ? { database: first, table: this.id() } : { table: first };
  }
  counter() {
    if (this.token.kind !== 'number' || !/^\d+$/.test(this.token.text))
      this.error('Expected integer counter');
    const n = BigInt(this.take());
    if (n > 18446744073709551615n) this.error('Counter out of range');
    return n || 1n;
  }
  integer() {
    if (
      this.token.kind !== 'number' ||
      !/^\d+$/.test(this.token.text) ||
      !Number.isSafeInteger(+this.token.text)
    )
      this.error('Expected a nonnegative integer');
    return Number(this.take());
  }
  list<T>(read: () => T) {
    const values = [read()];
    while (this.eat(',')) values.push(read());
    return values;
  }
  parens<T>(read: () => T) {
    this.require('(');
    const value = read();
    this.require(')');
    return value;
  }
  ids() {
    return this.parens(() => this.list(() => this.id()));
  }
  alias(allowText = false) {
    if (this.eat('as')) return allowText && this.token.kind === 'text' ? this.take() : this.id();
    if (
      this.token.kind === 'quoted' ||
      (allowText && this.token.kind === 'text') ||
      (this.token.kind === 'word' && !reserved.has(this.key))
    )
      return this.take();
  }
  expr(min = 0): Expr {
    let left = this.atom();
    for (;;) {
      const neg = this.key === 'not' && min <= 4 && this.eat('not');
      const op = this.key;
      if (neg && !['in', 'between', 'like'].includes(op)) this.error('Expected IN, LIKE or BETWEEN');
      if (!Object.hasOwn(precedence, op) || precedence[op] < min) break;
      const p = precedence[op];
      this.take();
      if (op === 'is') {
        const not = this.eat('not');
        if (!['true', 'false', 'null', 'unknown'].includes(this.key))
          this.error('Expected NULL, TRUE or FALSE');
        left = call('is ' + this.key, left);
        this.take();
        if (not) left = call('not', left);
      } else if (op === 'between') {
        const a = this.expr(5);
        this.require('and');
        left = call('between', left, a, this.expr(5));
      } else if (op === 'in') {
        left = call(
          'in',
          left,
          ...this.parens(() =>
            this.key === 'select'
              ? [{ kind: 'query' as const, select: this.select() }]
              : this.list(() => this.expr()),
          ),
        );
      } else left = call(op, left, this.expr(p + 1));
      if (neg) left = call('not', left);
    }
    return left;
  }
  atom(): Expr {
    const t = this.token;
    if (this.eat('?')) return { kind: 'parameter', index: this.count++ };
    if (this.eat('(')) {
      const x: Expr = this.key === 'select' ? { kind: 'query', select: this.select() } : this.expr();
      this.require(')');
      return x;
    }
    if (this.eat('*')) return field('*');
    if (this.eat('null')) return { kind: 'literal', value: null };
    if (this.eat('true')) return { kind: 'literal', value: 1, boolean: true };
    if (this.eat('false')) return { kind: 'literal', value: 0, boolean: true };
    if (this.eat('not')) return call('not', this.expr(4));
    if (['-', '+', '!', '~'].includes(this.key)) return call('unary' + this.take(), this.expr(11));
    if (this.eat('exists'))
      return call('exists', { kind: 'query', select: this.parens(() => this.select()) });
    if (this.eat('case')) {
      const operand = this.key === 'when' ? undefined : this.expr();
      const branches: [Expr, Expr][] = [];
      do {
        this.require('when');
        const cond = this.expr();
        this.require('then');
        branches.push([cond, this.expr()]);
      } while (this.key === 'when');
      const otherwise = this.eat('else') ? this.expr() : undefined;
      this.require('end');
      return { kind: 'case', operand, branches, otherwise };
    }
    if (t.kind === 'number') {
      const text = this.take();
      if (/^0x/i.test(text))
        return {
          kind: 'literal',
          value: Buffer.from(text.slice(2).padStart(Math.ceil((text.length - 2) / 2) * 2, '0'), 'hex'),
        };
      if (/[eE]/.test(text)) {
        if (!Number.isFinite(+text)) this.error('Number out of range');
        return { kind: 'literal', value: +text, approximate: true };
      }
      return text.includes('.')
        ? { kind: 'decimal', text }
        : { kind: 'literal', value: int(BigInt(text)) };
    }
    if (t.kind === 'text') {
      let value = this.take();
      while (this.token.kind === 'text') value += this.take();
      return { kind: 'literal', value };
    }
    let name = this.id();
    if (lower(name) === 'x' && this.token.kind === 'text') {
      const hex = this.take();
      if (!/^(?:[a-f0-9]{2})*$/i.test(hex)) this.error('Invalid hex literal');
      return { kind: 'literal', value: Buffer.from(hex, 'hex') };
    }
    if (this.eat('(')) {
      const fn = lower(name);
      if (fn === 'cast') {
        const value = this.expr();
        this.require('as');
        const type = lower(this.id());
        if (this.eat('(')) {
          this.integer();
          if (this.eat(',')) this.integer();
          this.require(')');
        }
        this.require(')');
        return call('cast:' + type, value);
      }
      const distinct = this.eat('distinct');
      const args = this.eat(')') ? [] : this.list(() => this.expr());
      if (args.length) this.require(')');
      const expression = { kind: 'call' as const, name: fn, args, distinct };
      if (!this.eat('over')) return expression;
      this.require('(');
      let partition: Expr[] = [];
      if (this.eat('partition')) {
        this.require('by');
        partition = this.list(() => this.expr());
      }
      const order = this.ordering();
      let frame: 'default' | 'all' | 'rows' = 'default';
      if (this.eat('rows')) {
        const between = this.eat('between');
        this.require('unbounded');
        this.require('preceding');
        frame = 'rows';
        if (between) {
          this.require('and');
          if (this.eat('unbounded')) {
            this.require('following');
            frame = 'all';
          } else {
            this.require('current');
            this.require('row');
          }
        }
      }
      this.require(')');
      return { kind: 'window', fn: expression, partition, order, frame };
    }
    if (this.eat('.')) {
      if (name.startsWith('@@')) return field('@@' + this.id());
      let col = this.eat('*') ? '*' : this.id();
      if (this.eat('.')) {
        name = col;
        col = this.eat('*') ? '*' : this.id();
      }
      return field(col, name);
    }
    if (
      t.kind === 'word' &&
      ['current_timestamp', 'current_date', 'current_time', 'default'].includes(lower(name))
    )
      return call(lower(name));
    return field(name);
  }
  ordering() {
    const order: Order[] = [];
    if (this.eat('order')) {
      this.require('by');
      do {
        const expr = this.expr();
        const descending = this.eat('desc');
        if (!descending) this.eat('asc');
        order.push({ expr, descending });
      } while (this.eat(','));
    }
    return order;
  }
  filter(): Filter {
    const order = this.ordering();
    let limit, offset;
    if (this.eat('limit')) {
      limit = this.expr();
      if (this.eat(',')) {
        offset = limit;
        limit = this.expr();
      } else if (this.eat('offset')) offset = this.expr();
    }
    return { order, limit, offset };
  }
  select(): Select {
    const ctes: [string, Select][] = [];
    if (this.eat('with')) {
      do {
        const alias = this.id();
        this.require('as');
        ctes.push([alias, this.parens(() => this.select())]);
      } while (this.eat(','));
    }
    this.require('select');
    const distinct = this.eat('distinct');
    if (!distinct) this.eat('all');
    const projections = this.list<Projection>(() => {
      const start = this.token.start;
      const expr = this.expr();
      const label =
        expr.kind === 'field'
          ? expr.name
          : expr.kind === 'literal' && typeof expr.value === 'string'
            ? expr.value
            : this.sql.slice(start, this.tokens[this.i - 1].end);
      return { expr, label, alias: this.alias(true) };
    });
    const sources: Source[] = [];
    if (this.eat('from')) {
      let join: Source['join'] = 'cross';
      for (;;) {
        const source = this.key === '(' ? this.parens(() => this.select()) : this.name();
        const alias =
          this.alias() ??
          ('table' in source
            ? source.table
            : fail('ER_DERIVED_MUST_HAVE_ALIAS', 'Derived table requires an alias'));
        const on = this.eat('on') ? this.expr() : undefined;
        const using = this.eat('using') ? this.ids() : undefined;
        if ((join === 'left' || join === 'right') && !on && !using) this.error('Expected ON or USING');
        sources.push({ source, alias, join, on, using });
        if (this.eat(',')) {
          join = 'cross';
          continue;
        }
        if (this.eat('left')) join = 'left';
        else if (this.eat('right')) join = 'right';
        else if (this.eat('cross')) join = 'cross';
        else if (this.eat('inner')) join = 'inner';
        else if (this.key === 'join') join = 'inner';
        else break;
        this.eat('outer');
        this.require('join');
      }
    }
    const where = this.eat('where') ? this.expr() : undefined;
    let group: Expr[] = [];
    if (this.eat('group')) {
      this.require('by');
      group = this.list(() => this.expr());
    }
    const having = this.eat('having') ? this.expr() : undefined;
    const filter = this.filter();
    let union;
    if (this.eat('union')) {
      const all = this.eat('all');
      if (!all) this.eat('distinct');
      union = { all, next: this.select() };
    }
    return {
      kind: 'select',
      ctes,
      distinct,
      projections,
      sources,
      where,
      group,
      having,
      ...filter,
      union,
    };
  }

  optional(create = false) {
    if (!this.eat('if')) return false;
    if (create) this.require('not');
    this.require('exists');
    return true;
  }
  keyDef(): Key {
    const primary = this.eat('primary');
    const unique = primary || this.eat('unique');
    if (primary) this.require('key');
    else if (!this.eat('key') && !this.eat('index') && !unique) this.error('Expected index');
    const name = primary ? 'PRIMARY' : this.key === '(' ? undefined : this.id();
    const columns = this.ids();
    return { name: name ?? columns[0], columns, unique };
  }
  column(keys: Key[], checks?: Expr[]): Column {
    const name = this.id(),
      raw = lower(this.id()),
      type = aliases.get(raw) ?? raw;
    if (!types.has(type)) unsupported('data type ' + type);
    const column: Column = { name, type, nullable: true, auto: false, unsigned: false };
    if (raw === 'serial') {
      column.auto = column.unsigned = true;
      column.nullable = false;
      keys.push({ name, columns: [name], unique: true });
    }
    if (type === 'enum')
      column.values = this.parens(() =>
        this.list(() => {
          if (this.token.kind !== 'text') this.error('Expected enum string');
          return this.take();
        }),
      );
    else if (this.eat('(')) {
      column.size = this.integer();
      if (this.eat(',')) column.scale = this.integer();
      this.require(')');
    }
    if (raw === 'bool' || raw === 'boolean') column.size = 1;
    if (type === 'decimal') {
      column.size ??= 10;
      column.scale ??= 0;
      if (column.size > 65 || column.size < 1 || column.scale > Math.min(30, column.size))
        this.error('Invalid decimal precision');
    }
    if (['varchar', 'varbinary'].includes(type) && !column.size) this.error('Expected column length');
    if (['binary', 'char'].includes(type)) {
      column.size ??= 1;
      if (column.size > 255) this.error('Invalid column length');
    }
    if (['timestamp', 'datetime', 'time'].includes(type) && (column.size ?? 0) > 6)
      this.error('Invalid fractional precision');
    for (;;) {
      if (this.eat('not')) {
        this.require('null');
        column.nullable = false;
      } else if (this.eat('null')) column.nullable = true;
      else if (this.eat('unsigned')) column.unsigned = true;
      else if (this.eat('auto_increment')) {
        column.auto = true;
        column.nullable = false;
      } else if (this.eat('primary')) {
        this.require('key');
        keys.push({ name: 'PRIMARY', unique: true, columns: [name] });
      } else if (this.eat('unique')) {
        this.eat('key');
        keys.push({ name, unique: true, columns: [name] });
      } else if (this.eat('default')) column.default = this.expr(11);
      else if (this.eat('on')) {
        this.require('update');
        column.onUpdate = this.expr(11);
      } else if (checks && this.eat('check')) checks.push(this.parens(() => this.expr()));
      else if (this.eat('comment')) {
        if (this.token.kind !== 'text') this.error('Expected comment');
        this.take();
      } else break;
    }
    return column;
  }
  foreign(name: string): Foreign {
    this.require('key');
    if (this.key !== '(') name = this.id();
    const columns = this.ids();
    this.require('references');
    const target = this.name(),
      references = this.ids();
    const fk: Foreign = {
      name,
      columns,
      target,
      references,
      onDelete: 'restrict',
      onUpdate: 'restrict',
    };
    while (this.eat('on')) {
      const which = this.eat('delete') ? 'onDelete' : 'onUpdate';
      if (which === 'onUpdate') this.require('update');
      if (this.eat('set')) {
        this.require('null');
        fk[which] = 'set null';
      } else if (this.eat('no')) this.require('action');
      else if (this.eat('cascade')) fk[which] = 'cascade';
      else this.require('restrict');
    }
    return fk;
  }
  options() {
    let next = 1n;
    while (!this.end && this.key !== ';') {
      this.eat('default');
      if (this.eat('auto_increment')) {
        this.eat('=');
        next = this.counter();
        continue;
      }
      const option = lower(this.id());
      if (option === 'character') this.require('set');
      if (!['engine', 'charset', 'character', 'collate', 'comment'].includes(option))
        unsupported('table option ' + option);
      this.eat('=');
      const value = lower(this.take());
      if (
        option !== 'comment' &&
        !['innodb', 'utf8mb4', 'utf8', 'utf8mb4_0900_ai_ci', 'utf8mb4_general_ci'].includes(value)
      )
        unsupported(option + ' ' + value);
    }
    return next;
  }
  create(): Statement {
    if (this.eat('database') || this.eat('schema')) {
      const optional = this.optional(true),
        database = this.id();
      this.options();
      return { kind: 'createDatabase', optional, database };
    }
    if (this.key === 'unique' || this.key === 'index') {
      const unique = this.eat('unique');
      this.require('index');
      const index = this.id();
      this.require('on');
      const name = this.name();
      return {
        kind: 'alter',
        name,
        actions: [{ kind: 'addIndex', key: { unique, name: index, columns: this.ids() } }],
      };
    }
    this.require('table');
    const optional = this.optional(true),
      name = this.name();
    const schema: Schema = { columns: [], keys: [], foreign: [], checks: [] };
    if (this.eat('like')) return { kind: 'create', optional, name, schema, next: 1n, like: this.name() };
    this.require('(');
    do {
      const constraint = this.eat('constraint') ? this.id() : '';
      if (['key', 'index', 'unique', 'primary'].includes(this.key)) schema.keys.push(this.keyDef());
      else if (this.eat('foreign'))
        schema.foreign.push(
          this.foreign(constraint || name.table + '_ibfk_' + (schema.foreign.length + 1)),
        );
      else if (this.eat('check')) schema.checks.push(this.parens(() => this.expr()));
      else schema.columns.push(this.column(schema.keys, schema.checks));
    } while (this.eat(','));
    this.require(')');
    return { kind: 'create', optional, name, schema, next: this.options() };
  }
  alter(): Alter {
    if (this.eat('modify')) {
      this.eat('column');
      const keys: Key[] = [];
      return { kind: 'modify', column: this.column(keys), keys };
    }
    if (this.eat('add')) {
      if (['key', 'index', 'primary', 'unique'].includes(this.key))
        return { kind: 'addIndex', key: this.keyDef() };
      this.eat('column');
      const keys: Key[] = [];
      return { kind: 'add', column: this.column(keys), keys };
    }
    if (this.eat('drop')) {
      if (this.eat('key') || this.eat('index')) return { kind: 'dropIndex', name: this.id() };
      if (this.eat('primary')) {
        this.require('key');
        return { kind: 'dropIndex', name: 'PRIMARY' };
      }
      this.eat('column');
      return { kind: 'drop', column: this.id() };
    }
    if (this.eat('auto_increment')) {
      this.eat('=');
      return { kind: 'increment', value: this.counter() };
    }
    this.require('rename');
    if (this.eat('column')) {
      const from = this.id();
      this.require('to');
      return { kind: 'renameColumn', from, to: this.id() };
    }
    if (!this.eat('to')) this.eat('as');
    return { kind: 'rename', name: this.id() };
  }
  assignments(): Assignments {
    return this.list(() => {
      let name = this.id();
      if (this.eat('.')) name = this.id();
      if (!this.eat(':=')) this.require('=');
      return [name, this.expr()];
    });
  }
  insert(replace: boolean): Statement {
    const ignore = this.eat('ignore');
    this.eat('into');
    const name = this.name();
    let columns =
      this.key === '('
        ? this.parens(() => (this.key === ')' ? [] : this.list(() => this.id())))
        : undefined;
    let rows: Expr[][] = [],
      select,
      alias;
    if (this.eat('values') || this.eat('value')) {
      rows = this.list(() => this.parens(() => (this.key === ')' ? [] : this.list(() => this.expr()))));
      if (this.eat('as')) alias = this.id();
    } else if (this.eat('set')) {
      const pairs = this.assignments();
      columns = pairs.map(([k]) => k);
      rows = [pairs.map(([, v]) => v)];
    } else select = this.select();
    let duplicate: Assignments = [];
    if (this.eat('on')) {
      this.require('duplicate');
      this.require('key');
      this.require('update');
      duplicate = this.assignments();
    }
    return { kind: 'insert', replace, ignore, name, columns, rows, select, duplicate, alias };
  }
  statement(): Statement {
    if (['with', 'select'].includes(this.key)) return this.select();
    if (this.eat('create')) return this.create();
    if (this.eat('drop')) {
      if (this.eat('database') || this.eat('schema'))
        return { kind: 'dropDatabase', optional: this.optional(), database: this.id() };
      if (this.eat('index')) {
        const index = this.id();
        this.require('on');
        return { kind: 'alter', name: this.name(), actions: [{ kind: 'dropIndex', name: index }] };
      }
      this.require('table');
      return { kind: 'drop', optional: this.optional(), names: this.list(() => this.name()) };
    }
    if (this.eat('alter')) {
      this.require('table');
      return { kind: 'alter', name: this.name(), actions: this.list(() => this.alter()) };
    }
    if (this.eat('truncate')) {
      this.eat('table');
      return { kind: 'truncate', name: this.name() };
    }
    if (this.eat('use')) return { kind: 'use', database: this.id() };
    if (this.eat('insert')) return this.insert(false);
    if (this.eat('replace')) return this.insert(true);
    if (this.key === 'update' || this.key === 'delete') {
      const kind = this.eat('update') ? 'update' : 'delete';
      if (kind === 'delete') {
        this.require('delete');
        this.require('from');
      }
      const name = this.name(),
        alias = this.alias() ?? name.table;
      let assignments: Assignments = [];
      if (kind === 'update') {
        this.require('set');
        assignments = this.assignments();
      }
      const where = this.eat('where') ? this.expr() : undefined;
      return { kind, name, alias, assignments, where, ...this.filter() };
    }
    if (this.eat('begin')) {
      this.eat('work');
      return { kind: 'begin' };
    }
    if (this.eat('start')) {
      this.require('transaction');
      return { kind: 'begin' };
    }
    if (this.eat('commit')) {
      this.eat('work');
      return { kind: 'commit' };
    }
    if (this.eat('rollback')) {
      this.eat('work');
      if (this.eat('to')) {
        this.eat('savepoint');
        return { kind: 'rollbackTo', name: this.id() };
      }
      return { kind: 'rollback' };
    }
    if (this.eat('savepoint')) return { kind: 'savepoint', name: this.id() };
    if (this.eat('release')) {
      this.require('savepoint');
      return { kind: 'release', name: this.id() };
    }
    if (this.eat('set')) {
      this.eat('session');
      if (this.eat('names')) {
        const charset = this.take();
        const assignments: Assignments = ['client', 'connection', 'results'].map((x) => [
          'character_set_' + x,
          { kind: 'literal', value: charset },
        ]);
        if (this.eat('collate'))
          assignments.push(['collation_connection', { kind: 'literal', value: this.id() }]);
        return { kind: 'set', assignments };
      }
      return { kind: 'set', assignments: this.assignments() };
    }
    if (this.eat('describe') || this.eat('desc'))
      return { kind: 'show', what: 'columns', name: this.name() };
    if (this.eat('explain')) return { kind: 'explain', select: this.select() };
    if (this.eat('show')) {
      const full = this.eat('full');
      this.eat('session');
      let what = lower(this.id()),
        name,
        database;
      if (what === 'create') {
        this.require('table');
        what = 'create table';
        name = this.name();
      }
      if (['columns', 'fields', 'index', 'indexes', 'keys'].includes(what)) {
        if (!this.eat('from')) this.require('in');
        name = this.name();
      }
      if (this.eat('from') || this.eat('in')) database = this.id();
      const pattern = this.eat('like') ? this.expr() : undefined;
      return { kind: 'show', what, name, database, pattern, full };
    }
    return this.error('Expected an SQL statement');
  }
  parse() {
    const statements: Statement[] = [];
    while (!this.end) {
      if (this.eat(';')) continue;
      statements.push(this.statement());
      if (!this.end) this.require(';');
    }
    if (!statements.length) fail('ER_EMPTY_QUERY', 'Query was empty');
    return { statements, count: this.count };
  }
}
export function parse(sql: string) {
  return new Parser(sql).parse();
}
