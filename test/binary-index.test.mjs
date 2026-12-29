import assert from 'node:assert/strict';
import test from 'node:test';
import { MySqlProtocolClient } from 'mysql-protocol';
import { MySQL } from '../dist/index.js';

async function open(t) {
  const db = await MySQL.open();
  t.after(() => db.close());
  return db;
}

test('binary lookups match visible bytes and keep snapshot indexes separate', async (t) => {
  const db = await open(t);
  const id = 9007199254740993n;
  const bytes = Uint8Array.of(41, 255, 0, 128, 42).subarray(1, 4);
  db.query('create table receipts (k varbinary(16) primary key, id bigint unsigned)');
  db.query('insert into receipts values (?,?),(?,?),(?,?)', [
    bytes,
    id,
    Buffer.from([254, 0, 128]),
    id + 1n,
    Buffer.alloc(0),
    id + 2n,
  ]);
  const select = 'select id from receipts where k=?';
  const [plan] = db.query('explain ' + select, [bytes]).rows;
  assert.equal(plan.key, 'PRIMARY');
  assert.equal(plan.type, 'const');
  assert.equal(plan.rows, 1);
  const find = db.prepare(select);
  assert.deepEqual(find.queryArray([bytes]).rows, [[id]]);
  assert.deepEqual(find.queryArray([Buffer.alloc(0)]).rows, [[id + 2n]]);
  assert.deepEqual(find.queryArray([Buffer.from([255, 0])]).rows, []);
  assert.deepEqual(db.queryArray('select id from receipts where ?=k', [bytes]).rows, [[id]]);
  const reader = db.connect();
  reader.query('begin');
  assert.deepEqual(reader.queryArray(select, [bytes]).rows, [[id]]);
  db.query('update receipts set k=? where id=?', [Buffer.from([255, 0]), id]);
  assert.deepEqual(find.queryArray([bytes]).rows, []);
  assert.deepEqual(reader.queryArray(select, [bytes]).rows, [[id]]);
  reader.query('rollback');
  assert.deepEqual(reader.queryArray(select, [bytes]).rows, []);
  db.exec('begin; delete from receipts; rollback');
  assert.deepEqual(find.queryArray([Buffer.from([255, 0])]).rows, [[id]]);
});

test('binary keys keep padding, repeated matches, and the mixed text comparison path', async (t) => {
  const db = await open(t);
  db.exec(`
    create table l(k binary(2), id int, index by_k(k));
    create table r(k varbinary(2), id int);
    insert into l values ('A', 1), ('a', 2), ('A', 3), (null, 4);
    insert into r values (X'4100', 5), (X'4100', 6), ('a', 7), (null, 8)`);
  const select = 'select id from l where k=? order by id';
  const value = Buffer.from([65, 0]);
  const [plan] = db.query('explain ' + select, [value]).rows;
  assert.equal(plan.key, 'by_k');
  assert.equal(plan.type, 'ref');
  assert.equal(plan.rows, 2);
  assert.deepEqual(db.queryArray(select, [value]).rows, [[1], [3]]);
  assert.deepEqual(db.queryArray(select, [Buffer.from('A')]).rows, []);
  assert.deepEqual(db.queryArray(select, ['A\0']).rows, [[1], [3]]);
  assert.deepEqual(
    db.queryArray('select l.id,r.id from l left join r using(k) order by l.id,r.id').rows,
    [
      [1, 5],
      [1, 6],
      [2, null],
      [3, 5],
      [3, 6],
      [4, null],
    ],
  );
  assert.deepEqual(
    db.queryArray('select l.id,r.id from l right join r on r.k=l.k order by r.id,l.id').rows,
    [
      [1, 5],
      [3, 5],
      [1, 6],
      [3, 6],
      [null, 7],
      [null, 8],
    ],
  );
  const mixed = "(select X'42' as k union all select 'a') as derived";
  for (const join of [mixed + ' join r', 'r join ' + mixed]) {
    assert.deepEqual(db.queryArray('select r.id from ' + join + ' using(k)').rows, [[7]]);
  }
  db.exec("create table names(k varchar(2) primary key); insert into names values ('A')");
  assert.deepEqual(db.queryArray('select k from names where k=?', [Buffer.from('a')]).rows, []);
  assert.deepEqual(db.queryArray('select k from names where k=?', ['a']).rows, [['A']]);
  assert.deepEqual(db.queryArray('select r.id from names join r using(k)').rows, []);
});

test('MySQL text streams and prepared statements can bind a sliced binary key', async (t) => {
  const db = await open(t);
  const server = await db.listen({ authentication: { mode: 'trust' } });
  const client = await MySqlProtocolClient.connect({
    host: '127.0.0.1',
    database: 'test',
    user: 'app',
    port: server.address().port,
  });
  t.after(() => client.close());
  const key = Buffer.from([0, 255, 0, 128, 81]).subarray(1, 4);
  const id = 9007199254740993n;
  db.query('create table events (k varbinary(16) unique, id bigint unsigned)');
  db.query('insert into events values (?,?)', [key, id]);
  const sql = 'select k,id from events where k=?';
  const expected = [{ k: key, id }];
  const rows = [];
  for await (const row of client.queryStream(sql, [key])) rows.push(row);
  assert.deepEqual(rows, expected);
  const statement = await client.prepare(sql);
  try {
    assert.deepEqual(await statement.executeRows([key]), expected);
  } finally {
    await statement.close();
  }
});
