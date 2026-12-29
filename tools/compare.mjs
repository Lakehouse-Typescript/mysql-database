import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import mysql from 'mysql2/promise';
import { MySQL } from '../dist/index.js';

if (!process.env.MYSQL_REFERENCE_SOCKET)
  throw new Error('Set MYSQL_REFERENCE_SOCKET to a local reference server socket');
const remote = await mysql.createConnection({
  socketPath: process.env.MYSQL_REFERENCE_SOCKET,
  user: process.env.MYSQL_REFERENCE_USER ?? 'root',
  password: process.env.MYSQL_REFERENCE_PASSWORD,
  rowsAsArray: true,
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
  flags: '-FOUND_ROWS',
});
const name = 'comparison_' + randomUUID().replaceAll('-', '');
const local = await MySQL.open(':memory:', { database: name });
const normalize = (rows) =>
  rows.map((row) =>
    row.map((v) => (v === null ? null : v instanceof Uint8Array ? v.toString('hex') : String(v))),
  );
const mismatches = [];
let total = 0;
async function compare(sql, args = []) {
  const run = async (fn) => {
    try {
      const r = await fn();
      return Array.isArray(r)
        ? normalize(r)
        : { affectedRows: r.affectedRows, insertId: String(r.insertId) };
    } catch (e) {
      if (e.errno === undefined) throw e;
      return { errno: e.errno, sqlState: e.sqlState };
    }
  };
  const expected = await run(async () => (await remote.query(sql, args))[0]);
  const actual = await run(() => {
    const r = local.queryArray(sql, args);
    return r.columns.length ? r.rows : r;
  });
  total++;
  try {
    assert.deepEqual(actual, expected);
  } catch {
    mismatches.push({ sql, args, actual, expected });
  }
}
let created = false;
try {
  await remote.query('CREATE DATABASE ' + name);
  created = true;
  await remote.query('USE ' + name);
  const [[version]] = await remote.query('SELECT VERSION()');
  console.log('Reference', version);
  for (const sql of [
    'CREATE TABLE u(id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(40) NOT NULL UNIQUE, active BOOLEAN DEFAULT TRUE)',
    'CREATE TABLE orders(id INT PRIMARY KEY AUTO_INCREMENT, uid INT, cost DECIMAL(10,2), CONSTRAINT ref FOREIGN KEY(uid) REFERENCES u(id) ON DELETE CASCADE)',
    "INSERT INTO u(name) VALUES ('Ada'),('Lee'),('Sam')",
    'INSERT INTO orders(uid,cost) VALUES (1,1.235),(2,12.50),(1,5),(3,NULL)',
    'SELECT * FROM orders ORDER BY id',
    'SELECT u.name,COUNT(o.id),SUM(cost),AVG(cost),MIN(cost),MAX(cost) FROM u LEFT JOIN orders o ON u.id=o.uid GROUP BY u.id ORDER BY u.id',
    'SELECT COUNT(*),COUNT(cost),COUNT(DISTINCT uid),SUM(cost),AVG(cost) FROM orders WHERE FALSE',
    'SELECT id,(SELECT COUNT(*) FROM orders o WHERE o.uid=u.id) FROM u ORDER BY id',
    'SELECT DISTINCT uid FROM orders WHERE cost IS NOT NULL ORDER BY uid DESC LIMIT 1 OFFSET 1',
    'SELECT name FROM u WHERE id IN (SELECT uid FROM orders WHERE cost>=5) ORDER BY name',
    "SELECT UPPER('abc'), LOWER('XYZ'), TRIM(' x '), CONCAT_WS('-',1,NULL,2), LENGTH('🌍'),CHAR_LENGTH('🌍'),SUBSTR('abcdef',-3,2)",
    "SELECT 'Ada'='áda',NULL<=>NULL,NULL=1,NULL OR 1,NULL AND 0,3 NOT IN (4,NULL),5 BETWEEN 1 AND 9",
    "SELECT 'alpha' LIKE 'a_ph%', 'cash%' LIKE 'cash\\\\%', COALESCE(NULL,2),IF(1,3,4),CASE 2 WHEN 1 THEN 'a' ELSE 'b' END",
    "SELECT JSON_UNQUOTE(JSON_EXTRACT('{\"key\":[\"value\"]}','$.key[0]')),JSON_VALID('bad')",
    'CREATE TABLE receipts(doc JSON, price DECIMAL(28,4))',
    `INSERT INTO receipts VALUES ('{"id":9007199254740992}',1),('{"id":9007199254740993}',2),
      ('{"id":18446744073709551615}',123456789012345678901234.1250)`,
    "SELECT COUNT(DISTINCT doc->>'$.id') FROM receipts",
    "SELECT doc->>'$.id',ROUND(price,2),FLOOR(price),CEIL(price) FROM receipts ORDER BY price",
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(JSON_OBJECT('doc',doc),'$.doc.id')),
        JSON_UNQUOTE(JSON_EXTRACT(JSON_ARRAY(price),'$[0]')) FROM receipts ORDER BY price`,
    "SELECT JSON_UNQUOTE(JSON_EXTRACT(JSON_ARRAY(9007199254740993,TRUE),'$[0]')),JSON_VALID('1e888')",
    'SELECT 10.00 AS price UNION SELECT 2 UNION SELECT 2.0 ORDER BY 1',
    'SELECT NULL AS n UNION SELECT 2.0 UNION SELECT -2.0000 WHERE FALSE UNION SELECT 10 ORDER BY n',
    "SELECT 2.0 AS v UNION SELECT '2.00' UNION SELECT 'hello' ORDER BY 1",
    'SELECT ROUND(18446744073709551615,-1)',
    'SELECT ROUND(-9223372036854775808,-1)',
    'SELECT 1+2*3, -4 DIV 3, 12 MOD 5, 2^3, ABS(-42), FLOOR(-1.2), CEIL(0.25)',
    'SELECT 1/2, 1/0, 1.20+3.40, 0.05*0.05, ROUND(3.125,2)',
    'SELECT 3 AS n UNION SELECT 1 UNION SELECT 3 ORDER BY n',
    'WITH totals AS (SELECT uid,SUM(cost) n FROM orders GROUP BY uid) SELECT uid,n FROM totals WHERE n>2 ORDER BY n',
    "INSERT INTO u(name) VALUES ('ada') ON DUPLICATE KEY UPDATE active=0",
    'SELECT LAST_INSERT_ID(),ROW_COUNT()',
    "INSERT IGNORE INTO u(name) VALUES ('Ada')",
    "INSERT INTO u(name) VALUES ('Fourth')",
    'UPDATE u SET active=0 WHERE id=1',
    'UPDATE u SET active=1 WHERE id=1',
    'START TRANSACTION',
    'UPDATE orders SET cost=cost+2 ORDER BY id LIMIT 2',
    'SAVEPOINT s',
    'DELETE FROM u WHERE id=2',
    'SELECT * FROM orders ORDER BY id',
    'ROLLBACK TO SAVEPOINT s',
    'SELECT * FROM orders ORDER BY id',
    'COMMIT',
    'INSERT INTO orders(uid,cost) VALUES (300,5)',
    'SELECT invalid FROM u WHERE 1=0',
    "INSERT INTO u(id,name) VALUES(1,'Duplicate')",
    'INSERT INTO u(name) VALUES (NULL)',
    "UPDATE u SET name=REPEAT('x',50) WHERE id=1",
    'SELECT * FROM missing_table',
    'SELECT id FROM u JOIN orders ON u.id=orders.uid',
    'CREATE TABLE sales(id INT PRIMARY KEY, region INT, amount DECIMAL(8,2))',
    'INSERT INTO sales VALUES(1,1,5),(2,1,5),(3,1,8),(4,2,2),(5,2,NULL)',
    'SELECT id,ROW_NUMBER() OVER(PARTITION BY region ORDER BY id),RANK() OVER(PARTITION BY region ORDER BY amount),DENSE_RANK() OVER(PARTITION BY region ORDER BY amount) FROM sales ORDER BY id',
    'SELECT id,SUM(amount) OVER(PARTITION BY region ORDER BY amount),AVG(amount) OVER(PARTITION BY region ORDER BY id ROWS UNBOUNDED PRECEDING),COUNT(*) OVER() FROM sales ORDER BY id',
    'SELECT id,LAG(amount) OVER(PARTITION BY region ORDER BY id),LEAD(amount) OVER(PARTITION BY region ORDER BY id),FIRST_VALUE(amount) OVER(ORDER BY id),LAST_VALUE(amount) OVER(ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM sales ORDER BY id',
    'SELECT id FROM (SELECT id,ROW_NUMBER() OVER(PARTITION BY region ORDER BY amount DESC,id) rn FROM sales) ranked WHERE rn=1 ORDER BY id',
    'SELECT region,SUM(amount) total,RANK() OVER(ORDER BY SUM(amount) DESC) r FROM sales GROUP BY region ORDER BY r',
    'CREATE TABLE ids(id INT PRIMARY KEY AUTO_INCREMENT,v INT UNIQUE)',
    'INSERT INTO ids(v) VALUES(1)',
    'BEGIN',
    'INSERT INTO ids(v) VALUES(2)',
    'ROLLBACK',
    'INSERT INTO ids(v) VALUES(3)',
    'INSERT INTO ids(v) VALUES(3)',
    'INSERT INTO ids(v) VALUES(4)',
    'SELECT * FROM ids ORDER BY id',
    'CREATE TABLE migration(id SERIAL PRIMARY KEY, balance INT NOT NULL)',
    'INSERT INTO migration(balance) VALUES (10),(20)',
    'ALTER TABLE migration MODIFY COLUMN balance BIGINT NOT NULL DEFAULT 0',
    'UPDATE migration SET balance=5000000000 WHERE id=1',
    'INSERT INTO migration(id) VALUES (DEFAULT)',
    'SELECT * FROM migration ORDER BY id',
    'CREATE TABLE balances(id INT PRIMARY KEY, amount INT NOT NULL, label VARCHAR(60))',
  ])
    await compare(sql);
  let seed = 123456;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let i = 0; i < 300; i++) {
    const id = next() % 40,
      amount = next() % 150;
    switch (next() % 6) {
      case 0:
      case 1:
        await compare(
          'INSERT INTO balances VALUES(?,?,?) ON DUPLICATE KEY UPDATE amount=amount+VALUES(amount)',
          [id, amount, 'label ' + id],
        );
        break;
      case 2:
        await compare('UPDATE balances SET amount=amount-? WHERE id=?', [amount, id]);
        break;
      case 3:
        await compare('DELETE FROM balances WHERE id=?', [id]);
        break;
      case 4:
        await compare(
          'SELECT id,amount,label FROM balances WHERE amount>? ORDER BY amount DESC,id LIMIT 5',
          [amount],
        );
        break;
      case 5:
        await compare(
          'SELECT COUNT(*),MIN(amount),MAX(amount),SUM(amount),AVG(amount) FROM balances WHERE id BETWEEN ? AND ?',
          [id, id + 10],
        );
        break;
    }
  }
  await compare('SELECT * FROM balances ORDER BY id');
  console.log(`${total - mismatches.length}/${total} comparisons matched`);
  if (mismatches.length) {
    console.dir(mismatches.slice(0, 10), { depth: 6 });
    process.exitCode = 1;
  }
} finally {
  try {
    if (created) await remote.query('DROP DATABASE ' + name);
  } finally {
    await remote.end();
    await local.close();
  }
}
