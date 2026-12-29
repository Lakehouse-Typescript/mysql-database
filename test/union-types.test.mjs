import assert from 'node:assert/strict';
import { test } from 'node:test';
import mysql from 'mysql2/promise';
import { MySqlColumnFlag as F } from 'mysql-protocol';
import { MySQL, MySqlColumnType as T } from '../dist/index.js';

test('UNION picks a common type before removing duplicates or sorting', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  for (const sql of [
    "SELECT 2.0 AS v UNION SELECT '2.00' UNION SELECT 'hello' UNION SELECT '2.0' ORDER BY 1",
    "SELECT 'hello' AS v UNION SELECT 2.0 UNION SELECT '2.00' UNION SELECT '2.0' ORDER BY v",
  ]) {
    const result = db.queryArray(sql);
    assert.equal(result.columns[0].type, T.VarString);
    assert.deepEqual(result.rows, [['2.0'], ['2.00'], ['hello']]);
  }
  assert.deepEqual(db.queryArray("SELECT 2 AS n UNION SELECT '2' UNION SELECT 10 ORDER BY n").rows, [
    ['10'],
    ['2'],
  ]);
  const floats = db.queryArray('SELECT 10.0 AS v UNION SELECT 2e0 UNION SELECT 2.00 ORDER BY 1');
  assert.equal(floats.columns[0].type, T.Double);
  assert.deepEqual(floats.rows, [[2], [10]]);
  assert.deepEqual(
    db.queryArray("SELECT JSON_ARRAY('A') UNION SELECT JSON_ARRAY('a') UNION SELECT JSON_ARRAY('A')")
      .rows,
    [['["A"]'], ['["a"]']],
  );
});

test('filtered decimal expressions and NULL preserve the result type and first label', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  for (const decimal of ['-2.0000', '2.0000 + 0', '1.00 * 2.00']) {
    const result = db.queryArray(`SELECT NULL AS price UNION SELECT 10 UNION SELECT 2.0
      UNION SELECT ${decimal} WHERE FALSE ORDER BY price`);
    assert.equal(result.columns[0].name, 'price');
    assert.equal(result.columns[0].type, T.NewDecimal);
    assert.equal(result.columns[0].decimals, 4);
    assert.deepEqual(result.rows, [[null], ['2.0000'], ['10.0000']]);
  }
  const ids = db.queryArray('SELECT NULL AS id UNION ALL SELECT 9007199254740993');
  assert.equal(ids.columns[0].type, T.LongLong);
  assert.deepEqual(ids.rows, [[null], [9007199254740993n]]);
});

test('UNION widens signed and unsigned integers and preserves binary bytes', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(`CREATE TABLE a(i TINYINT, n BIGINT UNSIGNED, b VARBINARY(8));
    CREATE TABLE b(i TINYINT UNSIGNED, n BIGINT, b VARCHAR(8));
    INSERT INTO a VALUES (-1,18446744073709551615,X'FF00');
    INSERT INTO b VALUES (255,-1,'é')`);
  const result = db.queryArray('SELECT * FROM a UNION ALL SELECT * FROM b ORDER BY n');
  assert.deepEqual(
    result.columns.map((c) => c.type),
    [T.Short, T.NewDecimal, T.VarString],
  );
  assert.equal(result.columns[2].characterSet, 63);
  assert.deepEqual(result.rows, [
    [255, '-1', Buffer.from('é')],
    [-1, '18446744073709551615', Buffer.from([255, 0])],
  ]);
});

test('mysql2 text and binary protocols agree on mixed JSON, decimal and unsigned columns', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  const server = await db.listen({
    authentication: { mode: 'password', getPassword: () => 'local-test' },
  });
  const client = await mysql.createConnection({
    user: 'app',
    password: 'local-test',
    host: '127.0.0.1',
    port: server.address().port,
    database: 'test',
    supportBigNumbers: true,
    bigNumberStrings: true,
    rowsAsArray: true,
  });
  t.after(() => client.destroy());
  for (const mode of ['query', 'execute']) {
    const [rows, fields] = await client[mode](`SELECT JSON_ARRAY(1) AS label, NULL AS doc,
      NULL AS id, 10.00 AS price, 1 AS mixed
      UNION ALL SELECT 'hi', JSON_ARRAY(2), 18446744073709551615, 2.1, 18446744073709551615
      ORDER BY price`);
    assert.deepEqual(rows, [
      ['hi', [2], '18446744073709551615', '2.10', '18446744073709551615'],
      ['[1]', null, null, '10.00', '1'],
    ]);
    assert.deepEqual(
      fields.map((f) => f.columnType),
      [T.Blob, T.Json, T.LongLong, T.NewDecimal, T.NewDecimal],
    );
    assert.ok(fields[2].flags & F.Unsigned);
    assert.equal(fields[3].decimals, 2);
    const [computed] = await client[mode]('SELECT 18446744073709551614 + 1 AS n');
    assert.deepEqual(computed, [['18446744073709551615']]);
    const [binary, [field]] = await client[mode]("SELECT 2.50 AS label UNION ALL SELECT X'FE00'");
    assert.equal(field.columnType, T.VarString);
    assert.equal(field.characterSet, 63);
    assert.deepEqual(binary, [[Buffer.from('2.50')], [Buffer.from([254, 0])]]);
  }
  await client.end();
});
