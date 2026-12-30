import { MySqlError, type MySqlErrorCode, type MySqlResultColumnDefinition } from 'mysql-protocol';
import { Decimal } from 'decimal.js';

export const Exact = Decimal.clone({ precision: 80, rounding: Decimal.ROUND_HALF_UP });
export type Value = string | number | bigint | Uint8Array | null;
export type Parameter = Value | boolean | Date;
export type Scalar = Value | Decimal;
export type Row = Value[];
export type Name = { database?: string; table: string };
export type Expr =
  | { kind: 'literal'; value: Value; boolean?: boolean; approximate?: boolean }
  | { kind: 'decimal'; text: string }
  | { kind: 'parameter'; index: number }
  | { kind: 'field'; name: string; table?: string }
  | { kind: 'call'; name: string; args: Expr[]; distinct?: boolean }
  | {
      kind: 'window';
      fn: Extract<Expr, { kind: 'call' }>;
      partition: Expr[];
      order: Order[];
      frame: 'default' | 'rows' | 'all';
    }
  | { kind: 'case'; operand?: Expr; branches: [Expr, Expr][]; otherwise?: Expr }
  | { kind: 'query'; select: Select };
export type Projection = { expr: Expr; label: string; alias?: string };
export type Order = { expr: Expr; descending: boolean };
export type Filter = { where?: Expr; order: Order[]; limit?: Expr; offset?: Expr };
export type Source = {
  source: Name | Select;
  alias: string;
  join: 'cross' | 'inner' | 'left' | 'right';
  on?: Expr;
  using?: string[];
};
export type Select = Filter & {
  kind: 'select';
  distinct: boolean;
  projections: Projection[];
  sources: Source[];
  group: Expr[];
  having?: Expr;
  union?: { all: boolean; next: Select };
  ctes?: [string, Select][];
};
export type Column = {
  name: string;
  type: string;
  size?: number;
  scale?: number;
  unsigned: boolean;
  nullable: boolean;
  auto: boolean;
  default?: Expr;
  onUpdate?: Expr;
  values?: string[];
};
export type Key = { name: string; columns: string[]; unique: boolean };
export type Foreign = {
  name: string;
  columns: string[];
  target: Name;
  references: string[];
  onDelete: string;
  onUpdate: string;
};
export type Schema = { columns: Column[]; keys: Key[]; foreign: Foreign[]; checks: Expr[] };
// Allocation survives statement failure and transaction rollback, like InnoDB.
export type Table = Schema & { name: string; rows: Row[]; sequence: { next: bigint } };
export type Catalog = Map<string, Map<string, Table>>;
export type Assignments = [string, Expr][];
export type Alter =
  | { kind: 'add' | 'modify'; column: Column; keys: Key[] }
  | { kind: 'drop'; column: string }
  | { kind: 'addIndex'; key: Key }
  | { kind: 'dropIndex'; name: string }
  | { kind: 'rename'; name: string }
  | { kind: 'renameColumn'; from: string; to: string }
  | { kind: 'increment'; value: bigint };
export type Statement =
  | Select
  | { kind: 'createDatabase' | 'dropDatabase'; database: string; optional: boolean }
  | { kind: 'use'; database: string }
  | { kind: 'create'; name: Name; schema: Schema; optional: boolean; next: bigint; like?: Name }
  | { kind: 'drop'; names: Name[]; optional: boolean }
  | { kind: 'truncate'; name: Name }
  | { kind: 'alter'; name: Name; actions: Alter[] }
  | {
      kind: 'insert';
      name: Name;
      columns?: string[];
      rows: Expr[][];
      select?: Select;
      ignore: boolean;
      replace: boolean;
      duplicate: Assignments;
      alias?: string;
    }
  | (Filter & { kind: 'update' | 'delete'; name: Name; alias: string; assignments: Assignments })
  | { kind: 'show'; what: string; database?: string; name?: Name; pattern?: Expr; full?: boolean }
  | { kind: 'set'; assignments: Assignments }
  | { kind: 'begin' | 'commit' | 'rollback' }
  | { kind: 'savepoint' | 'release' | 'rollbackTo'; name: string }
  | { kind: 'explain'; select: Select };
export type ResultSet = {
  columns: MySqlResultColumnDefinition[];
  rows: Row[];
  affectedRows: number;
  insertId: number | bigint;
  warningCount: number;
  statusFlags?: number;
};
export function result(rows: Row[] = [], names: string[] = [], affectedRows = 0): ResultSet {
  return { columns: names.map((name) => ({ name })), rows, affectedRows, insertId: 0, warningCount: 0 };
}
export function fail(code: MySqlErrorCode, message: string): never {
  throw new MySqlError(message, { code });
}
export function unsupported(feature: string): never {
  return fail('ER_NOT_SUPPORTED_YET', 'Unsupported SQL feature: ' + feature);
}
export function lower(name: string) {
  return name.toLowerCase();
}
export function int(n: bigint): number | bigint {
  return n >= Number.MIN_SAFE_INTEGER && n <= Number.MAX_SAFE_INTEGER ? Number(n) : n;
}
export function output(v: Scalar): Value {
  return Decimal.isDecimal(v) ? v.toFixed(Math.min(30, v.dp())) : v;
}
export function call(name: string, ...args: Expr[]): Expr {
  return { kind: 'call', name, args };
}
export const version = '8.0.0-mysql-database';
export const variables: Record<string, Value> = {
  version,
  version_comment: 'MySQL Database for TypeScript',
  character_set_client: 'utf8mb4',
  character_set_connection: 'utf8mb4',
  character_set_results: 'utf8mb4',
  character_set_server: 'utf8mb4',
  collation_connection: 'utf8mb4_0900_ai_ci',
  collation_server: 'utf8mb4_0900_ai_ci',
  time_zone: '+00:00',
  system_time_zone: 'UTC',
  transaction_isolation: 'REPEATABLE-READ',
  max_allowed_packet: 67108864,
  lower_case_table_names: 0,
  sql_mode: 'STRICT_TRANS_TABLES',
  auto_increment_increment: 1,
  autocommit: 1,
  foreign_key_checks: 1,
};
export interface Context {
  catalog: Catalog;
  database: string;
  user: string;
  id: number;
  params: readonly Value[];
  preparing?: boolean;
  now: string;
  lastId: number | bigint;
  rowCount: number;
  variables: Map<string, Value>;
  foundRows: boolean;
}
export function database(catalog: Catalog, name: string) {
  if (!name) fail('ER_NO_DB_ERROR', 'No database selected');
  return catalog.get(name) ?? fail('ER_BAD_DB_ERROR', "Unknown database '" + name + "'");
}
export function table(ctx: Context, name: Name): Table {
  const db = name.database ?? ctx.database;
  return (
    database(ctx.catalog, db).get(name.table) ??
    fail('ER_NO_SUCH_TABLE', `Table '${db}.${name.table}' doesn't exist`)
  );
}
export function indexOf(columns: Column[], name: string) {
  const index = columns.findIndex((c) => lower(c.name) === lower(name));
  if (index === -1) fail('ER_BAD_FIELD_ERROR', "Unknown column '" + name + "'");
  return index;
}
export function field(name: string, table?: string): Expr {
  return { kind: 'field', name, table };
}
