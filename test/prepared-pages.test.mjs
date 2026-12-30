import assert from 'node:assert/strict';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { MySQL } from '../dist/index.js';

async function setup(t) {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(`create table moves(no int primary key, id bigint unique, note text);
    insert into moves values (3,9007199254740993,'東口'), (1,-9223372036854775808,null),
    (4,9007199254740992,'é'), (2,9223372036854775807,'é')`);
  return db;
}

test('prepared page bounds use execution values, including subsequent binds', async (t) => {
  const db = await setup(t);
  const server = await db.listen({ authentication: { mode: 'trust' } });
  const c = await mysql.createConnection({
    host: '127.0.0.1',
    port: server.address().port,
    database: 'test',
    user: 'app',
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  t.after(() => c.destroy());
  const sql = 'select * from moves order by no limit ? offset ?';
  const pages = await c.prepare(sql);
  try {
    for (const args of [
      [2, 0],
      [2, 2],
      [1, 0],
      [0, 1],
      [5, 4],
      [4, 0],
    ]) {
      const [actual, fields] = await pages.execute(args);
      assert.deepEqual(actual, (await c.query(sql, args))[0]);
      assert.deepEqual(
        fields.map((f) => f.columnType),
        [3, 8, 253],
      );
    }
    await assert.rejects(pages.execute([null, 0]), { errno: 1210 });
    await assert.rejects(pages.execute([1, -1]), { errno: 1210 });
    await assert.rejects(pages.execute([1.5, 0]), { errno: 1210 });
    assert.deepEqual((await pages.execute([1, 0]))[0], [
      { no: 1, id: '-9223372036854775808', note: null },
    ]);
  } finally {
    await pages.close();
  }
  for (const sql of [
    'select id from moves order by no limit ?,?',
    'select * from (select no,id from moves order by no desc limit ?) x order by no limit ?',
    'with a as (select * from moves order by no limit ?) select no from a order by no desc limit ?',
    'select no from moves where no<3 union all select no from moves where no>=3 order by no limit ? offset ?',
  ]) {
    assert.deepEqual((await c.execute(sql, [2, 1]))[0], (await c.query(sql, [2, 1]))[0]);
  }
});

test('ordered pages follow the visible primary key snapshot, aliases and stable ties', async (t) => {
  const db = await setup(t);
  const session = db.connect();
  const sql = 'select no as pos,id,note from moves order by pos limit ? offset ?';
  const byPage = session.prepare(sql);
  const read = () => byPage.queryArray([2, 1]).rows;
  session.query('begin');
  const before = [
    [2, 9223372036854775807n, 'é'],
    [3, 9007199254740993n, '東口'],
  ];
  assert.deepEqual(read(), before);
  db.exec('update moves set no=5 where no=2');
  assert.deepEqual(read(), before);
  session.query('rollback');
  assert.deepEqual(read(), [
    [3, 9007199254740993n, '東口'],
    [4, 9007199254740992n, 'é'],
  ]);
  session.exec('begin; delete from moves where no=3');
  assert.deepEqual(read(), [
    [4, 9007199254740992n, 'é'],
    [5, 9223372036854775807n, 'é'],
  ]);
  session.query('rollback');
  for (const fields of ['m.*', 'note,no', 'no as id,id as no', 'no as n,no as q', 'id,note']) {
    for (const order of ['no', 'm.no', '1', 'id', 'note', 'no desc', 'id desc,no']) {
      const selection = 'select ' + fields + ' from moves m order by ' + order;
      assert.deepEqual(
        db.queryArray(selection + ' limit ?,?', [1, 2]).rows,
        db.queryArray(selection).rows.slice(1, 3),
        selection,
      );
    }
  }
  db.exec(
    'create table legs(city int, segment int, primary key(city,segment)); insert into legs values(2,5),(1,3),(2,1),(1,7)',
  );
  for (const by of ['city', 'city desc', 'segment', 'city']) {
    const q = 'select * from legs order by ' + by;
    assert.deepEqual(db.queryArray(q + ' limit 2 offset 1').rows, db.queryArray(q).rows.slice(1, 3));
  }
});

test('page bounds follow filtering, aggregates, distinct, and computed projections', async (t) => {
  const db = await setup(t);
  for (const sql of [
    'select no from moves where no>1 order by no',
    'select no, id+1 as x from moves order by no',
    'select no, sum(id) over(order by no) as running from moves order by no',
    'select distinct note from moves order by no',
    'select no, count(*) from moves group by no order by no',
    'select no from moves having no>1 order by no',
  ]) {
    assert.deepEqual(
      db.queryArray(sql + ' limit 1 offset 1').rows,
      db.queryArray(sql).rows.slice(1, 2),
      sql,
    );
  }
  assert.throws(() => db.query('explain select no from moves order by no limit ?', [-1]), {
    code: 'ER_WRONG_ARGUMENTS',
  });
});

test('wide computed IDs keep the same metadata on each page including an empty page', async (t) => {
  const db = await setup(t);
  const sql = 'select id+1 as label from moves order by no';
  const full = db.query(sql);
  assert.equal(full.rows[1].label, '9223372036854775808');
  const query = db.prepare(sql + ' limit ? offset ?');
  for (let i = 0; i <= 4; i++) {
    const one = query.query([1, i]);
    assert.deepEqual(one.columns, full.columns);
    assert.deepEqual(one.rows, full.rows.slice(i, i + 1));
  }
});
