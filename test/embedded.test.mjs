import test from 'node:test';
import assert from 'node:assert/strict';
import { MySQL, MySqlError } from '../dist/index.js';
async function open(t) {
  const db = await MySQL.open();
  t.after(() => db.close());
  return db;
}
const code = (name) => (error) => error instanceof MySqlError && error.code === name;

test('object reads protect duplicate names and preserve literal column names', async (t) => {
  const db = await open(t);
  const sql = 'SELECT 1 AS item, 2 AS item';
  const prepared = db.prepare(sql);
  assert.throws(() => db.query(sql), code('ER_DUP_FIELDNAME'));
  assert.throws(() => prepared.query(), code('ER_DUP_FIELDNAME'));
  assert.throws(() => db.query(sql + ' WHERE FALSE'), code('ER_DUP_FIELDNAME'));
  assert.deepEqual(prepared.queryArray().rows, [[1, 2]]);
  const [row] = db.query('SELECT 1 AS a, 2 AS `__proto__`, 3 AS `constructor`').rows;
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.deepEqual(Object.entries(row), [
    ['a', 1],
    ['__proto__', 2],
    ['constructor', 3],
  ]);
});

test('parameters are values and scripts honor quotes, escapes and comments', async (t) => {
  const db = await open(t);
  const sets = db.exec(
    "/* ; */ CREATE TABLE `order` (`select` TEXT); INSERT INTO `order` VALUES ('a;?'),('it''s'); -- ;\nSELECT * FROM `order`;",
  );
  assert.deepEqual(sets[2].rows, [['a;?'], ["it's"]]);
  const s = "'); DROP TABLE `order`; -- ?";
  db.query('INSERT INTO `order` VALUES (?)', [s]);
  assert.deepEqual(db.query('SELECT `select` AS value FROM `order` WHERE `select`=?', [s]).rows, [
    { value: s },
  ]);
  assert.deepEqual(db.queryArray("SELECT '?',? AS a,? AS a # ?\n", [1, 2]).rows, [['?', 1, 2]]);
  for (const sql of ['select 1; select 2', 'select 1 /*', 'select 1 trailing extra', "select '"])
    assert.throws(() => db.query(sql), code('ER_PARSE_ERROR'));
  assert.throws(() => db.query('SELECT ?'), code('ER_WRONG_ARGUMENTS'));
  assert.throws(() => db.query('SELECT 1', [1]), code('ER_WRONG_ARGUMENTS'));
});
test('MySQL duplicate handling, exact values and insert metadata', async (t) => {
  const db = await open(t);
  db.query(
    'CREATE TABLE t(id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20) NOT NULL UNIQUE, amount DECIMAL(12,2) DEFAULT 0, ok BOOL DEFAULT true)',
  );
  const first = db.query("INSERT INTO t(name,amount) VALUES ('Ada',1.235),('Lee',3)");
  assert.equal(first.affectedRows, 2);
  assert.equal(first.insertId, 1);
  assert.equal(
    db.query("INSERT INTO t(name,amount) VALUES ('ada',3) ON DUPLICATE KEY UPDATE amount=VALUES(amount)")
      .affectedRows,
    2,
  );
  assert.deepEqual(db.queryArray('SELECT LAST_INSERT_ID(),ROW_COUNT()').rows, [[1, 2]]);
  assert.equal(db.query("INSERT INTO t(name) VALUES ('Sam')").insertId, 4);
  assert.deepEqual(db.queryArray('SELECT SUM(amount),AVG(amount),COUNT(DISTINCT amount) FROM t').rows, [
    ['6.00', '2.000000', 2],
  ]);
  assert.equal(db.query("INSERT IGNORE INTO t(name) VALUES ('Sam')").warningCount, 1);
  assert.equal(db.query("REPLACE INTO t(id,name) VALUES (2,'Lee')").affectedRows, 2);
  db.query('INSERT INTO t(id,name) VALUES (?,?)', [18446744073709551615n, 'max']);
  assert.equal(db.query('SELECT id FROM t ORDER BY id DESC LIMIT 1').rows[0].id, 18446744073709551615n);
  assert.throws(
    () => db.query("INSERT INTO t(name) VALUES ('overflow')"),
    code('ER_WARN_DATA_OUT_OF_RANGE'),
  );
});
test('failed writes preserve earlier data and do not poison the session', async (t) => {
  const db = await open(t);
  db.exec(
    "CREATE TABLE t(id INT PRIMARY KEY,v VARCHAR(4) UNIQUE NOT NULL,n TINYINT UNSIGNED, CHECK (n > 0));INSERT INTO t VALUES (1,'a',1),(2,'b',2)",
  );
  for (const [sql, name] of [
    ["insert into t values (3,'c',3),(4,'Á',4)", 'ER_DUP_ENTRY'],
    ["update t set v='x'", 'ER_DUP_ENTRY'],
    ['update t set v=null', 'ER_BAD_NULL_ERROR'],
    ["update t set v='large'", 'ER_DATA_TOO_LONG'],
    ['update t set n=0', 'ER_CHECK_CONSTRAINT_VIOLATED'],
    ['update t set n=256', 'ER_WARN_DATA_OUT_OF_RANGE'],
    ['insert into t(id) values(9)', 'ER_NO_DEFAULT_FOR_FIELD'],
    ['update t set missing=2 where false', 'ER_BAD_FIELD_ERROR'],
    ['delete from t where misspelled=42', 'ER_BAD_FIELD_ERROR'],
    ['insert into t values(1)', 'ER_WRONG_VALUE_COUNT_ON_ROW'],
  ]) {
    assert.throws(() => db.query(sql), code(name), sql);
    assert.deepEqual(db.queryArray('select * from t').rows, [
      [1, 'a', 1],
      [2, 'b', 2],
    ]);
  }
  assert.equal(db.query('update t set n=n+1 order by id desc limit 1').affectedRows, 1);
  assert.equal(db.query('delete from t order by n desc limit 1').affectedRows, 1);
  assert.deepEqual(db.queryArray('select * from t').rows, [[1, 'a', 1]]);
});
test('joins, grouping, CTEs, subqueries, union ordering and null logic', async (t) => {
  const db = await open(t);
  db.exec(
    "CREATE TABLE u(id int primary key,name varchar(20)); CREATE TABLE o(id int primary key,uid int,n decimal(8,2)); INSERT INTO u VALUES (1,'Ada'),(2,'Sam'),(3,'Joe'); INSERT INTO o VALUES (1,1,3),(2,1,4.5),(3,2,2)",
  );
  assert.deepEqual(
    db.queryArray(
      'SELECT u.name,COUNT(o.id),SUM(o.n) total FROM u LEFT JOIN o ON u.id=o.uid GROUP BY u.id HAVING total>=? ORDER BY total DESC',
      [2],
    ).rows,
    [
      ['Ada', 2, '7.50'],
      ['Sam', 1, '2.00'],
    ],
  );
  assert.deepEqual(
    db.queryArray(
      'WITH c AS (SELECT uid,COUNT(*) n FROM o GROUP BY uid) SELECT name,n FROM u JOIN c ON c.uid=u.id ORDER BY n DESC LIMIT ? OFFSET ?',
      [1, 1],
    ).rows,
    [['Sam', 1]],
  );
  assert.deepEqual(
    db.queryArray('SELECT id,(SELECT SUM(n) FROM o WHERE uid=u.id) FROM u ORDER BY id').rows,
    [
      [1, '7.50'],
      [2, '2.00'],
      [3, null],
    ],
  );
  assert.deepEqual(
    db.queryArray('SELECT name FROM u WHERE NOT EXISTS (SELECT 1 FROM o WHERE uid=u.id)').rows,
    [['Joe']],
  );
  assert.deepEqual(
    db.queryArray('SELECT 3 AS n UNION SELECT 3 UNION ALL SELECT 1 ORDER BY n LIMIT 2').rows,
    [[1], [3]],
  );
  assert.deepEqual(
    db.queryArray(
      'SELECT NULL = NULL, NULL <=> NULL, NULL AND FALSE, TRUE OR NULL, 2 NOT IN (1,NULL), 1 BETWEEN 0 AND 1',
    ).rows,
    [[null, 1, 0, 1, null, 1]],
  );
  assert.deepEqual(
    db.queryArray("SELECT CASE WHEN id=1 THEN upper(name) ELSE '-' END FROM u WHERE name LIKE 'a%'")
      .rows,
    [['ADA']],
  );
  assert.throws(() => db.query('select id from u join o on u.id=o.uid'), code('ER_NON_UNIQ_ERROR'));
  assert.throws(() => db.query('select (select id from u)'), code('ER_SUBQUERY_NO_1_ROW'));
});
test('dates, JSON and binary values survive binding and reads are isolated', async (t) => {
  const db = await open(t);
  db.query("create table t(d datetime(3), j json, b varbinary(10), kind enum('one','two'))");
  const input = Buffer.from([1, 2, 255]);
  db.query('insert into t values(?,?,?,?)', [
    new Date('2024-02-29T13:06:00.123Z'),
    '{"a":["hi"]}',
    input,
    'ONE',
  ]);
  input.fill(0);
  const row = db.query("select d, j->>'$.a[0]' label,b,kind from t").rows[0];
  assert.deepEqual(row, {
    d: '2024-02-29 13:06:00.123',
    label: 'hi',
    b: Buffer.from([1, 2, 255]),
    kind: 'one',
  });
  row.b.fill(9);
  assert.deepEqual(db.query('select hex(b) x from t').rows, [{ x: '0102FF' }]);
  assert.throws(() => db.query("update t set j='{'"), code('ER_INVALID_JSON_TEXT'));
  assert.throws(() => db.query("update t set d='2023-02-29'"), code('ER_TRUNCATED_WRONG_VALUE'));
});
test('schema changes, introspection and insert-select', async (t) => {
  const db = await open(t);
  db.exec(
    'create database shop;use shop;create table a(id int primary key);insert into a values (1),(2);alter table a add column n int default 4, rename column id to k;create index n_index on a(n);create table b like a;insert into b select * from a;alter table b rename to z',
  );
  assert.deepEqual(db.queryArray("show tables like 'z'").rows, [['z']]);
  assert.deepEqual(db.queryArray('select * from z').rows, [
    [1, 4],
    [2, 4],
  ]);
  assert.deepEqual(
    db.queryArray(
      "select column_name from information_schema.columns where table_schema=database() and table_name='z' order by ordinal_position",
    ).rows,
    [['k'], ['n']],
  );
  assert.equal(db.query('describe z').rows[0].Key, 'PRI');
  assert.equal(db.query('show index from z').rows[1].Key_name, 'n_index');
  assert.throws(() => db.query('create unique index dup on z(n)'), code('ER_DUP_ENTRY'));
  db.exec(
    'drop index n_index on a;alter table a drop column n;truncate z;drop table a,z;drop database shop;use test',
  );
  assert.throws(() => db.query('select * from shop.z'), code('ER_BAD_DB_ERROR'));
});
test('foreign keys cascade updates and deletes and reject missing parents', async (t) => {
  const db = await open(t);
  db.exec(
    'create table p(id int primary key);create table c(id int primary key, pid int, constraint ref foreign key(pid) references p(id) on delete cascade on update cascade);insert into p values(1);insert into c values(1,1),(2,null)',
  );
  assert.throws(() => db.query('insert into c values(3,22)'), code('ER_NO_REFERENCED_ROW_2'));
  db.query('update p set id=2');
  assert.equal(db.query('select pid from c where id=1').rows[0].pid, 2);
  db.query('delete from p');
  assert.deepEqual(db.queryArray('select * from c').rows, [[2, null]]);
});
test('decimal scale survives expressions, aggregates and derived table ordering', async (t) => {
  const db = await open(t);
  db.exec('create table amounts(v decimal(9,2));insert into amounts values (12.5),(6.24)');
  assert.deepEqual(
    db.queryArray('select 1/2,10.00/3*3,1.20+3.40,0.05*0.05,min(v),max(v) from amounts').rows,
    [['0.5000', '10.000000', '4.60', '0.0025', '6.24', '12.50']],
  );
  assert.deepEqual(
    db.queryArray('select total from (select sum(v) total from amounts group by v) q order by total')
      .rows,
    [['6.24'], ['12.50']],
  );
});
test('indexes preserve snapshot visibility and invalidate on change, rollback and failure', async (t) => {
  const db = await open(t);
  db.exec(
    "create table t(id int primary key, v varchar(20) unique, k int,index by_k(k));insert into t values (1,'Ada',2),(2,'Lee',2)",
  );
  const reader = db.connect();
  const find = (s, k) => s.queryArray('select id from t where k=? order by id', [k]).rows;
  reader.query('begin');
  assert.deepEqual(find(reader, 2), [[1], [2]]);
  assert.equal(db.query('explain select id from t where k=2').rows[0].key, 'by_k');
  assert.equal(db.query('explain select * from t where id=1').rows[0].type, 'const');
  assert.deepEqual(db.queryArray("select id from t where v='ádA'").rows, [[1]]);
  db.query('update t set k=3 where id=1');
  assert.deepEqual(find(reader, 2), [[1], [2]]);
  assert.deepEqual(find(db, 2), [[2]]);
  reader.query('rollback');
  assert.deepEqual(find(reader, 3), [[1]]);
  assert.throws(() => db.query("insert into t values (3,'Sam',3),(4,'Lee',3)"), { errno: 1062 });
  db.query("insert into t values (3,'Sam',3)");
  assert.deepEqual(find(db, 3), [[1], [3]]);
  db.exec('begin; delete from t where k=3; rollback');
  assert.deepEqual(find(db, 3), [[1], [3]]);
  db.exec('drop index by_k on t');
  assert.equal(db.query('explain select * from t where k=2').rows[0].type, 'ALL');
});
test('auto-increment allocations survive rollback and ignored or failed duplicates', async (t) => {
  const db = await open(t);
  db.exec(
    "create table t(id int primary key auto_increment, v varchar(10) unique);insert into t(v) values('x');begin;insert into t(v) values('y');rollback;insert into t(v) values('z')",
  );
  assert.throws(() => db.query("insert into t(v) values('z')"), { errno: 1062 });
  assert.equal(db.query("insert into t(v) values('w')").insertId, 5);
  db.exec('truncate t');
  assert.equal(db.query("insert into t(v) values('again')").insertId, 1);
});
test('USING coalesces keys, incoming row aliases and inline checks', async (t) => {
  const db = await open(t);
  db.exec(
    "create table a(id int primary key,n int check (n>0));create table b(id int primary key, label text);insert into a values(1,3),(2,1);insert into b values(1,'a');insert into a values(1,2) as incoming on duplicate key update n=n+incoming.n",
  );
  assert.deepEqual(db.queryArray('select id,n,label from a left join b using(id) order by id').rows, [
    [1, 5, 'a'],
    [2, 1, null],
  ]);
  assert.deepEqual(db.queryArray('select * from a join b using(id)').rows, [[1, 5, 'a']]);
  assert.throws(() => db.query('update a set n=0'), { errno: 3819 });
});
test('RIGHT JOIN USING preserves qualified keys and exposes the shared key to later joins', async (t) => {
  const db = await open(t);
  db.exec(`CREATE TABLE a(label TEXT, id INT, tag VARCHAR(10));
    CREATE TABLE b(note TEXT, tag VARCHAR(10), id INT);
    CREATE TABLE c(id INT PRIMARY KEY, n INT);
    INSERT INTO a VALUES ('first',1,'OLD'),('second',2,'other');
    INSERT INTO b VALUES ('match','old',1),('extra','new',3);
    INSERT INTO c VALUES (3,42)`);
  const join = ' FROM a RIGHT JOIN b USING(id,tag)';
  assert.deepEqual(
    db.queryArray('SELECT id, a.id left_id, b.id right_id, tag, a.tag, b.tag' + join + ' ORDER BY id')
      .rows,
    [
      [1, 1, 1, 'old', 'OLD', 'old'],
      [3, null, 3, 'new', null, 'new'],
    ],
  );
  assert.deepEqual(db.queryArray('SELECT b.id' + join + ' WHERE a.id IS NULL').rows, [[3]]);
  assert.deepEqual(db.queryArray('SELECT id,n' + join + ' JOIN c USING(id)').rows, [[3, 42]]);
  const all = db.queryArray('SELECT *' + join + ' ORDER BY id');
  assert.deepEqual(
    all.columns.map((f) => f.name),
    ['tag', 'id', 'note', 'label'],
  );
  assert.deepEqual(all.rows, [
    ['old', 1, 'match', 'first'],
    ['new', 3, 'extra', null],
  ]);
  assert.deepEqual(db.queryArray('SELECT a.*, b.*' + join + ' WHERE a.id IS NULL').rows, [
    [null, null, null, 'extra', 'new', 3],
  ]);
  assert.deepEqual(db.queryArray('SELECT * FROM a LEFT JOIN b USING(tag,id) ORDER BY id').rows, [
    [1, 'OLD', 'first', 'match'],
    [2, 'other', 'second', null],
  ]);
});

test('duplicate labels resolve by source and report ambiguity before filtering', async (t) => {
  const db = await open(t);
  db.exec(`CREATE TABLE a(k INT PRIMARY KEY, x INT); INSERT INTO a VALUES(2,17),(3,23);
    CREATE TABLE b(k INT PRIMARY KEY, y INT); INSERT INTO b VALUES(1,4),(3,8)`);
  const join = ' FROM a RIGHT JOIN b USING(k)';
  for (const sql of [
    'SELECT a.k,b.k' + join + ' HAVING k=1',
    'SELECT a.*,b.*' + join + ' ORDER BY k',
    'SELECT a.k,b.k' + join + ' GROUP BY k',
    'SELECT a.k AS lhs,b.k AS rhs' + join + ' HAVING k=1',
    'SELECT k AS v,x AS V FROM a WHERE FALSE HAVING v=17',
    'SELECT k AS v,x AS v FROM a HAVING SUM(v)=1',
    'SELECT k AS v,x AS v FROM a WHERE FALSE ORDER BY v+1',
  ])
    assert.throws(() => db.queryArray(sql), { errno: 1052, sqlState: '23000' }, sql);
  assert.deepEqual(db.queryArray('SELECT a.k,b.k' + join + ' HAVING b.k=1').rows, [[null, 1]]);
  assert.throws(() => db.queryArray('SELECT *' + join + ' HAVING a.k IS NULL'), { errno: 1054 });
  assert.deepEqual(db.queryArray('SELECT a.k,b.k' + join + ' ORDER BY 1').rows, [
    [null, 1],
    [3, 3],
  ]);
  assert.deepEqual(db.queryArray('SELECT k AS v,a.k AS v FROM a HAVING v=3').rows, [[3, 3]]);
  assert.deepEqual(db.queryArray('SELECT x AS v,k+1 AS v FROM a HAVING v=3').rows, [[17, 3]]);
  assert.deepEqual(db.queryArray('SELECT x AS k FROM a GROUP BY a.k HAVING k>10').rows, []);
  assert.deepEqual(db.queryArray('SELECT x AS k FROM a HAVING k>10 ORDER BY k').rows, [[17], [23]]);
});

test('HAVING resolves projected names, aggregate inputs and correlated references separately', async (t) => {
  const db = await open(t);
  db.exec('CREATE TABLE a(k INT PRIMARY KEY, x INT); INSERT INTO a VALUES(2,17),(3,23)');
  assert.deepEqual(db.queryArray('SELECT x+1 AS z FROM a HAVING (SELECT z)>20').rows, [[24]]);
  assert.deepEqual(db.queryArray('SELECT x AS foo FROM a HAVING EXISTS(SELECT 1 WHERE foo>20)').rows, [
    [23],
  ]);
  assert.deepEqual(
    db.queryArray('SELECT x AS k FROM a HAVING k>10 AND EXISTS(SELECT 1 WHERE k>2)').rows,
    [[23]],
  );
  assert.deepEqual(db.queryArray('SELECT COUNT(*) FROM a GROUP BY k HAVING k>2').rows, [[1]]);
  assert.deepEqual(db.queryArray('SELECT k+1 AS n FROM a GROUP BY k HAVING SUM(n)>3').rows, [[4]]);
  assert.deepEqual(db.queryArray('SELECT x AS k FROM a GROUP BY x HAVING SUM(k)>2').rows, [[23]]);
  assert.throws(() => db.queryArray('SELECT x AS foo FROM a HAVING k=2'), { errno: 1054 });
  assert.throws(() => db.queryArray('SELECT x AS foo FROM a WHERE EXISTS(SELECT 1 WHERE foo>1)'), {
    errno: 1054,
  });
  assert.throws(() => db.queryArray('SELECT SUM(k) total FROM a HAVING (SELECT total)=5'), {
    errno: 1247,
    sqlState: '42S22',
  });
});

test('function names resolve before filtering without evaluating discarded expressions', async (t) => {
  const db = await open(t);
  db.exec('CREATE TABLE a(x INT); INSERT INTO a VALUES (1)');
  for (const sql of [
    'SELECT nosuchfn(x) FROM a HAVING FALSE',
    'SELECT nosuchfn(x) FROM a WHERE FALSE',
    'SELECT CASE WHEN FALSE THEN nosuchfn(x) END FROM a',
    'SELECT nosuchfn(NULL)',
  ])
    assert.throws(() => db.queryArray(sql), { errno: 1305, sqlState: '42000' }, sql);
  assert.deepEqual(db.queryArray('SELECT LAST_INSERT_ID(8) FROM a HAVING FALSE').rows, []);
  assert.deepEqual(db.queryArray('SELECT LAST_INSERT_ID()').rows, [[0]]);
});

test('USING compares decimal values across scales and keeps each projected scale', async (t) => {
  const db = await open(t);
  db.exec(`CREATE TABLE lhs(k DECIMAL(6,2) PRIMARY KEY); CREATE TABLE rhs(k DECIMAL(6,3) PRIMARY KEY);
    INSERT INTO lhs VALUES (3.00); INSERT INTO rhs VALUES (3.000),(5.000)`);
  assert.deepEqual(
    db.queryArray('SELECT k,lhs.k lkey,rhs.k rkey FROM lhs RIGHT JOIN rhs USING(k) ORDER BY k').rows,
    [
      ['3.000', '3.00', '3.000'],
      ['5.000', null, '5.000'],
    ],
  );
});

test('GROUP BY positions follow expanded wildcard columns even in outer joins', async (t) => {
  const db = await open(t);
  db.exec(`CREATE TABLE orders(id INT PRIMARY KEY, amount INT);
    CREATE TABLE notes(id INT PRIMARY KEY, description TEXT);
    INSERT INTO orders VALUES(1,5),(2,5),(3,7);
    INSERT INTO notes VALUES(1,'old'),(4,'new')`);
  assert.deepEqual(db.queryArray('SELECT *, COUNT(*) FROM orders GROUP BY 1 ORDER BY 1').rows, [
    [1, 5, 1],
    [2, 5, 1],
    [3, 7, 1],
  ]);
  assert.deepEqual(
    db.queryArray(
      'SELECT o.*, COUNT(n.id) FROM orders o LEFT JOIN notes n USING(id) GROUP BY 1 ORDER BY 1',
    ).rows,
    [
      [1, 5, 1],
      [2, 5, 0],
      [3, 7, 0],
    ],
  );
  assert.deepEqual(
    db.queryArray('SELECT *, COUNT(*) FROM orders RIGHT JOIN notes USING(id) GROUP BY 1 ORDER BY 1')
      .rows,
    [
      [1, 'old', 5, 1],
      [4, 'new', null, 1],
    ],
  );
  assert.throws(() => db.query('SELECT * FROM orders WHERE FALSE GROUP BY 3'), { errno: 1054 });
});

test('HAVING filters groups and rows before ranking, totals, navigation and window ordering', async (t) => {
  const db = await open(t);
  db.exec(`CREATE TABLE sales(id INT PRIMARY KEY, region INT, amount DECIMAL(8,2));
    INSERT INTO sales VALUES(1,1,1),(2,2,2),(3,2,3),(4,3,7),(5,4,NULL)`);
  const report = db.prepare(`SELECT region, SUM(amount) AS revenue,
      ROW_NUMBER() OVER (ORDER BY SUM(amount)) AS rn, SUM(SUM(amount)) OVER () AS total
    FROM sales GROUP BY region HAVING revenue>=? ORDER BY region`);
  assert.deepEqual(report.queryArray([5]).rows, [
    [2, '5.00', 1, '12.00'],
    [3, '7.00', 2, '12.00'],
  ]);
  assert.deepEqual(report.queryArray([7]).rows, [[3, '7.00', 1, '7.00']]);
  assert.deepEqual(report.queryArray([8]).rows, []);
  assert.deepEqual(
    db.queryArray(`SELECT region, LAG(SUM(amount)) OVER (ORDER BY region)
      FROM sales GROUP BY region HAVING SUM(amount)>1 ORDER BY region`).rows,
    [
      [2, null],
      [3, '5.00'],
    ],
  );
  assert.deepEqual(
    db.queryArray(`SELECT region, SUM(amount) AS revenue FROM sales GROUP BY region
      HAVING revenue>1 ORDER BY ROW_NUMBER() OVER (ORDER BY SUM(amount) DESC)`).rows,
    [
      [3, '7.00'],
      [2, '5.00'],
    ],
  );
  assert.deepEqual(
    db.queryArray('SELECT amount AS v, COUNT(*) OVER () FROM sales HAVING v>=3 ORDER BY v').rows,
    [
      ['3.00', 2],
      ['7.00', 2],
    ],
  );
  assert.deepEqual(
    db.queryArray('SELECT region, SUM(amount) AS total FROM sales GROUP BY region HAVING total IS NULL')
      .rows,
    [[4, null]],
  );
  assert.throws(
    () => db.query('SELECT id FROM sales WHERE FALSE HAVING ROW_NUMBER() OVER (ORDER BY id)>1'),
    { errno: 3593, sqlState: 'HY000' },
  );
  assert.throws(
    () =>
      db.query('SELECT id, ROW_NUMBER() OVER (ORDER BY id)+2 AS x FROM sales WHERE FALSE HAVING x>5'),
    { errno: 3594, sqlState: 'HY000' },
  );
});

test('windows respect partitions, peer groups, explicit row frames and navigation', async (t) => {
  const db = await open(t);
  db.exec(
    'create table sales(id int primary key, region int, amount int);insert into sales values (1,1,5),(2,1,5),(3,1,8),(4,2,2)',
  );
  const rows = db.queryArray(`SELECT id, DENSE_RANK() OVER (PARTITION BY region ORDER BY amount),
 RANK() OVER (PARTITION BY region ORDER BY amount),
 SUM(amount) OVER (PARTITION BY region ORDER BY amount),
 SUM(amount) OVER (PARTITION BY region ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
 LAG(amount,1,0) OVER (PARTITION BY region ORDER BY id),
 LEAD(amount) OVER (PARTITION BY region ORDER BY id)
 FROM sales ORDER BY id`).rows;
  assert.deepEqual(rows, [
    [1, 1, 1, '10', '5', 0, 5],
    [2, 1, 1, '10', '10', 5, 8],
    [3, 2, 3, '18', '18', 5, null],
    [4, 1, 1, '2', '2', 0, null],
  ]);
  assert.deepEqual(
    db.queryArray(
      'select id from (select id,row_number() over(partition by region order by amount desc,id) as rn from sales) x where rn=1 order by id',
    ).rows,
    [[3], [4]],
  );
});
test('prepared statements bind fresh values and track schema changes and session lifetime', async (t) => {
  const db = await open(t);
  const s = db.connect();
  s.query('create table t(k int primary key,v varchar(20))');
  const add = s.prepare('insert into t values (?,?)');
  const get = s.prepare("select *, '?' literal from t where k=?");
  assert.equal(add.parameterCount, 2);
  assert.equal(get.parameterCount, 1);
  add.query([1, 'one']);
  add.query([2, 'two']);
  assert.deepEqual(get.query([1]).rows, [{ k: 1, v: 'one', literal: '?' }]);
  assert.deepEqual(get.queryArray([2]).rows, [[2, 'two', '?']]);
  assert.throws(() => add.query([3]), { code: 'ER_WRONG_ARGUMENTS' });
  s.query('alter table t add flag bool default 1');
  assert.deepEqual(get.queryArray([1]).rows, [[1, 'one', 1, '?']]);
  s.close();
  assert.throws(() => get.query([1]), /closed/);
});
test('SHOW CREATE round-trips checks, timestamp precision, defaults and the next id', async (t) => {
  const db = await open(t);
  db.exec(
    "create table t(id bigint unsigned primary key auto_increment,n int not null check(n between 1 and 8),state enum('new','done') default 'new',created datetime(3) default current_timestamp(3), unique key item(n,state)) auto_increment=9007199254740995;insert into t(n) values(2)",
  );
  const ddl = db.query('show create table t').rows[0]['Create Table'];
  db.query(ddl.replace('CREATE TABLE `t`', 'CREATE TABLE `copy`'));
  assert.equal(db.query('insert into copy(n) values(4)').insertId, 9007199254740996n);
  const row = db.query('select * from copy').rows[0];
  assert.match(row.created, /\.\d{3}$/);
  assert.equal(row.state, 'new');
  assert.throws(() => db.query('insert into copy(n) values(9)'), { errno: 3819 });
  assert.throws(() => db.query('insert into copy(n) values(4)'), { errno: 1062 });
});
