import {
  fail,
  indexOf,
  int,
  result,
  table,
  type Assignments,
  type Context,
  type Expr,
  type Name,
  type Row,
  type Statement,
  type Table,
  type Value,
} from './model.js';
import { compare, evaluate, qualifiedOnly, truth, validate, type Scope } from './expressions.js';
import {
  checkRows,
  convert,
  defaultFor,
  foreignCheck,
  metadata,
  writableIndexes,
  writeTable,
} from './schema.js';
import { select, slice, sortRows } from './select.js';

type Change = { before: Row; after?: Row };
function same(a: Row, b: Row) {
  return a.every(
    (v, i) =>
      v === b[i] ||
      (v instanceof Uint8Array && b[i] instanceof Uint8Array && Buffer.from(v).equals(b[i])),
  );
}
function cascade(ctx: Context, db: string, t: Table, changes: Change[], depth = 0) {
  if (!ctx.variables.get('foreign_key_checks') || !changes.length) return;
  if (depth >= 15) fail('ER_ROW_IS_REFERENCED_2', 'Cascade depth exceeded');
  for (const [schema, tables] of ctx.catalog)
    for (const [name, child] of tables)
      for (const fk of child.foreign) {
        if ((fk.target.database ?? schema) !== db || fk.target.table !== t.name) continue;
        const ref = fk.references.map((n) => indexOf(t.columns, n)),
          cols = fk.columns.map((n) => indexOf(child.columns, n));
        const copy = writeTable(ctx, { database: schema, table: name });
        const next: Change[] = [];
        copy.rows = copy.rows.flatMap((row) => {
          if (cols.some((i) => row[i] === null)) return [row];
          const change = changes.find((x) => ref.every((j, i) => !compare(x.before[j], row[cols[i]])));
          if (!change) return [row];
          if (change.after && ref.every((i) => !compare(change.after![i], change.before[i])))
            return [row];
          const action = change.after ? fk.onUpdate : fk.onDelete;
          if (action === 'restrict') fail('ER_ROW_IS_REFERENCED_2', 'Referenced row: ' + fk.name);
          if (action === 'cascade' && !change.after) {
            next.push({ before: row });
            return [];
          }
          const updated = row.slice();
          for (const [i, j] of cols.entries())
            updated[j] = convert(copy.columns[j], action === 'set null' ? null : change.after![ref[i]]);
          next.push({ before: row, after: updated });
          return [updated];
        });
        checkRows(ctx, copy, schema);
        cascade(ctx, schema, copy, next, depth + 1);
      }
}
function scopeFor(ctx: Context, t: Table, db: string, alias = t.name): Scope {
  return { fields: metadata(t, db, alias), row: [], select: (stmt, outer) => select(ctx, stmt, outer) };
}
function isDefault(e: Expr) {
  return e.kind === 'call' && e.name === 'default';
}
function advance(t: Table, i: number, v: Value) {
  if (t.columns[i].auto && v !== null && BigInt(String(v)) >= t.sequence.next)
    t.sequence.next = BigInt(String(v)) + 1n;
}
function updateRow(ctx: Context, t: Table, assignments: Assignments, scope: Scope) {
  const row = scope.row.slice(),
    assigned = new Set<number>();
  for (const [name, e] of assignments) {
    const i = indexOf(t.columns, name),
      c = t.columns[i];
    assigned.add(i);
    row[i] = isDefault(e) ? defaultFor(ctx, c) : convert(c, evaluate(ctx, e, { ...scope, row }));
    advance(t, i, row[i]);
  }
  if (!same(row, scope.row))
    for (const [i, c] of t.columns.entries())
      if (c.onUpdate && !assigned.has(i)) row[i] = convert(c, evaluate(ctx, c.onUpdate));
  return row;
}
function finish(ctx: Context, t: Table, name: Name, changes: Change[], added: Row[] = []) {
  const db = name.database ?? ctx.database;
  checkRows(ctx, t, db, added.concat(changes.flatMap((c) => (c.after ? [c.after] : []))));
  cascade(ctx, db, t, changes);
  foreignCheck(ctx);
}
export function insert(ctx: Context, s: Extract<Statement, { kind: 'insert' }>) {
  const selectRows = s.select ? select(ctx, s.select) : undefined;
  const oldTable = table(ctx, s.name),
    t = writeTable(ctx, s.name),
    db = s.name.database ?? ctx.database;
  const scope = scopeFor(ctx, t, db);
  const positions = s.columns?.map((n) => indexOf(t.columns, n)) ?? t.columns.map((_, i) => i);
  if (new Set(positions).size !== positions.length)
    fail('ER_FIELD_SPECIFIED_TWICE', 'Column specified twice');
  const indexes = writableIndexes(oldTable, t),
    changes: Change[] = [],
    added: Row[] = [],
    out = result();
  let firstId: number | bigint | undefined, explicitId: number | bigint | undefined;
  const auto = t.columns.findIndex((c) => c.auto);
  for (const [r, values] of (selectRows?.rows ?? s.rows).entries()) {
    if (values.length !== positions.length && (values.length || s.columns?.length || selectRows))
      fail('ER_WRONG_VALUE_COUNT_ON_ROW', 'Column count does not match value count at row ' + (r + 1));
    const row: Row = Array(t.columns.length).fill(null);
    const provided = new Set<number>();
    for (let p = 0; p < values.length; p++) {
      const i = positions[p],
        c = t.columns[i];
      const e = s.rows[r]?.[p];
      if (e && isDefault(e)) continue;
      const v = e ? evaluate(ctx, e, { ...scope, row }) : selectRows!.rows[r][p];
      if (c.auto && (v === null || !compare(v, 0))) continue;
      row[i] = convert(c, v);
      provided.add(i);
      advance(t, i, row[i]);
    }
    for (const [i, c] of t.columns.entries())
      if (!provided.has(i)) row[i] = c.auto ? convert(c, int(t.sequence.next++)) : defaultFor(ctx, c);
    const conflicts = indexes.conflicts(row);
    if (conflicts.size) {
      if (s.duplicate.length) {
        const old = conflicts.keys().next().value!;
        const frame = { ...scope, row: old, inserted: row };
        if (s.alias) {
          const incoming = metadata(t, db, s.alias);
          incoming.forEach((f) => qualifiedOnly.add(f));
          frame.fields = scope.fields.concat(incoming);
          frame.row = old.concat(row);
        }
        const updated = updateRow(ctx, t, s.duplicate, frame).slice(0, t.columns.length);
        if (!same(old, updated)) {
          indexes.remove(old);
          indexes.add(updated);
          t.rows[t.rows.indexOf(old)] = updated;
          changes.push({ before: old, after: updated });
          out.affectedRows += 2;
        } else if (ctx.foundRows) out.affectedRows++;
        if (auto >= 0) out.insertId = updated[auto] as number | bigint;
        continue;
      }
      if (s.ignore) {
        out.warningCount++;
        continue;
      }
      if (s.replace) {
        for (const old of conflicts.keys()) {
          indexes.remove(old);
          t.rows.splice(t.rows.indexOf(old), 1);
          changes.push({ before: old });
          out.affectedRows++;
        }
      }
    }
    indexes.add(row);
    t.rows.push(row);
    added.push(row);
    out.affectedRows++;
    if (auto >= 0) {
      if (!provided.has(auto)) firstId ??= row[auto] as number | bigint;
      else explicitId = row[auto] as number | bigint;
    }
  }
  finish(ctx, t, s.name, changes, added);
  if (firstId !== undefined) ctx.lastId = firstId;
  out.insertId = firstId ?? explicitId ?? out.insertId;
  return out;
}
export function mutate(ctx: Context, s: Extract<Statement, { kind: 'update' | 'delete' }>) {
  const oldTable = table(ctx, s.name),
    t = writeTable(ctx, s.name),
    db = s.name.database ?? ctx.database,
    scope = scopeFor(ctx, t, db, s.alias);
  if (s.where) validate(s.where, scope);
  for (const [n, e] of s.assignments) {
    indexOf(t.columns, n);
    validate(e, scope);
  }
  for (const o of s.order) validate(o.expr, scope);
  const rows = t.rows.filter((row) => !s.where || truth(evaluate(ctx, s.where, { ...scope, row })));
  const targets = slice(
    ctx,
    s,
    sortRows(rows, s, (row, e) => evaluate(ctx, e, { ...scope, row })),
  );
  const changes: Change[] = [];
  if (s.kind === 'delete') {
    const deleted = new Set(targets);
    t.rows = t.rows.filter((row) => !deleted.has(row));
    for (const before of targets) changes.push({ before });
  } else {
    const updates = new Map<Row, Row>(),
      indexes = writableIndexes(oldTable, t);
    for (const before of targets) {
      const after = updateRow(ctx, t, s.assignments, { ...scope, row: before });
      if (same(before, after)) continue;
      indexes.remove(before);
      indexes.add(after);
      updates.set(before, after);
      changes.push({ before, after });
    }
    t.rows = t.rows.map((row) => updates.get(row) ?? row);
  }
  finish(ctx, t, s.name, changes);
  return result([], [], ctx.foundRows ? targets.length : changes.length);
}
