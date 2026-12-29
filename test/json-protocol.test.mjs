import assert from 'node:assert/strict';
import { test } from 'node:test';
import mysql from 'mysql2/promise';
import { MySQL, MySqlColumnType as T } from '../dist/index.js';

test('mysql2 can read exact JSON numerals and rounded decimal results in both protocols', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  const server = await db.listen({
    authentication: { mode: 'password', getPassword: () => 'local-test' },
  });
  const client = await mysql.createConnection({
    host: '127.0.0.1',
    port: server.address().port,
    user: 'app',
    password: 'local-test',
    database: 'test',
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
  });
  t.after(() => client.destroy());
  await client.query('CREATE TABLE receipts (doc JSON, price DECIMAL(28,4))');
  await client.execute('INSERT INTO receipts VALUES (?,?)', [
    '{"id":18446744073709551615}',
    '123456789012345678901234.1250',
  ]);
  for (const mode of ['query', 'execute']) {
    const [rows, fields] = await client[mode](`SELECT doc, doc->>'$.id' AS id,
        JSON_OBJECT('receipt',doc,'price',price) AS details, ROUND(price,2) AS rounded,
        FLOOR(price) AS whole FROM receipts`);
    assert.deepEqual(rows, [
      {
        doc: '{"id":18446744073709551615}',
        id: '18446744073709551615',
        details: '{"receipt":{"id":18446744073709551615},"price":123456789012345678901234.1250}',
        rounded: '123456789012345678901234.13',
        whole: '123456789012345678901234',
      },
    ]);
    assert.deepEqual(
      fields.map((f) => f.columnType),
      [T.Json, T.VarString, T.Json, T.NewDecimal, T.NewDecimal],
    );
  }
  await client.end();
});
