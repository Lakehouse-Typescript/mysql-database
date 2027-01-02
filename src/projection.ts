import {
  MySqlColumnFlag as F,
  MySqlColumnType as T,
  type MySqlResultColumnDefinition as Field,
} from 'mysql-protocol';
import { fail, lower, output, result, type Context, type Expr, type ResultSet, type Row } from './model.js';
import { evaluate, numeric, text } from './expressions.js';
import { typeName } from './schema.js';

export function info(ctx: Context, name: string) {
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

export type Item = { expr: Expr; column: { -readonly [P in keyof Field]: Field[P] }; index?: number };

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
export function unionColumns(sets: ResultSet[]): Field[] {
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

// Bind only referenced labels. Array results may repeat a label, and projecting
// the same source column twice still leaves an unambiguous reference.
export function projectedIndex(name: string, items: Item[], names: string[], fields: Field[]) {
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
