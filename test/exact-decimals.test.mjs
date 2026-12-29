import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MySQL, MySqlColumnType } from '../dist/index.js';

test('UNION uses a common decimal scale before distinct, positional ordering and limits', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  const amounts = db.query('SELECT 10.00 AS n UNION SELECT 2.0 UNION SELECT 2.00 ORDER BY 1');
  assert.deepEqual(amounts.rows, [{ n: '2.00' }, { n: '10.00' }]);
  assert.equal(amounts.columns[0].type, MySqlColumnType.NewDecimal);
  assert.equal(amounts.columns[0].decimals, 2);
  assert.deepEqual(
    db.queryArray(`SELECT 2 AS amount UNION ALL SELECT 10.0 UNION SELECT 2.00
    UNION ALL SELECT 2.000 UNION ALL SELECT NULL ORDER BY amount DESC LIMIT 3`).rows,
    [['10.000'], ['2.000'], ['2.000']],
  );
  assert.deepEqual(
    db.queryArray(`SELECT NULL AS amount UNION SELECT 2 UNION SELECT 4.0000 WHERE FALSE
    UNION SELECT 10.1 ORDER BY 1`).rows,
    [[null], ['2.0000'], ['10.1000']],
  );
});

test('prepared unions keep wide decimals exact in derived tables and leave text fields alone', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(`CREATE TABLE orders (id BIGINT UNSIGNED, price DECIMAL(25,3), label VARCHAR(20));
    INSERT INTO orders VALUES (18446744073709551615,9007199254740993.101,'P'),(2,10.000,'T')`);
  const query = db.prepare(`WITH totals AS (
    SELECT id,price,label FROM orders UNION SELECT ?,9007199254740993.1010,'P'
    UNION SELECT 1,2,'Z') SELECT price,label FROM totals ORDER BY price`);
  assert.deepEqual(query.queryArray([18446744073709551615n]).rows, [
    ['2.0000', 'Z'],
    ['10.0000', 'T'],
    ['9007199254740993.1010', 'P'],
  ]);
  assert.deepEqual(db.queryArray("SELECT '2.0' AS n UNION SELECT '2.00' ORDER BY 1").rows, [
    ['2.0'],
    ['2.00'],
  ]);
});

test('round, floor and ceiling stay exact beyond the safe integer range', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  assert.deepEqual(
    db.queryArray(
      `SELECT ROUND(9007199254740993.125,2), ROUND(-9007199254740993.125,2),
    FLOOR(9007199254740993.25), CEILING(-9007199254740993.25), ROUND(18446744073709551611,-1),
    ROUND(1.2000,3), ROUND(1.2,8), ROUND(NULL,2), FLOOR(123456789012345678901234567890.33),
    ROUND(100.0000,1+1),ROUND(5.1234,?)`,
      [2],
    ).rows,
    [
      [
        '9007199254740993.13',
        '-9007199254740993.13',
        9007199254740993n,
        -9007199254740993n,
        18446744073709551610n,
        '1.200',
        '1.2',
        null,
        '123456789012345678901234567890',
        '100.00',
        '5.1200',
      ],
    ],
  );
  for (const value of ['18446744073709551615', '9223372036854775807', '-9223372036854775808'])
    assert.throws(() => db.query(`SELECT ROUND(${value},-1)`), { errno: 1690, sqlState: '22003' });
});
