import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MySQL } from '../dist/index.js';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mysql-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function setup(t) {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(
    'create table t(id int primary key,n int);insert into t values(1,1);create table other(id int)',
  );
  return db;
}
const read = (s) => s.query('select n from t where id=1').rows[0].n;
test('repeatable reads, rollback to savepoint, autocommit and close', async (t) => {
  const db = await setup(t),
    a = db.connect(),
    b = db.connect();
  a.exec(
    'set autocommit=0;update t set n=2;savepoint one;update t set n=3;savepoint two;update t set n=4;rollback to one',
  );
  assert.equal(read(a), 2);
  assert.equal(read(b), 1);
  assert.throws(() => a.query('rollback to two'), { errno: 1305 });
  a.query('release savepoint one');
  a.query('set autocommit=1');
  assert.equal(read(b), 2);
  a.query('start transaction');
  assert.equal(read(a), 2);
  b.query('update t set n=5');
  assert.equal(read(a), 2);
  a.query('rollback');
  assert.equal(read(a), 5);
  a.exec('begin;delete from t');
  a.close();
  assert.equal(read(b), 5);
  assert.throws(() => read(a), /closed/);
  await db.close();
  await db.close();
  assert.throws(() => read(b), /closed/);
  assert.throws(() => db.connect(), /closed/);
});
test('snapshot writers merge independent tables and reject conflicts', async (t) => {
  const db = await setup(t),
    a = db.connect(),
    b = db.connect();
  a.exec('begin;update t set n=4');
  b.query('insert into other values(1)');
  a.query('commit');
  assert.equal(read(b), 4);
  assert.deepEqual(a.queryArray('select * from other').rows, [[1]]);
  a.exec('begin;update t set n=5');
  b.query('update t set n=6');
  assert.throws(() => a.query('commit'), { code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001' });
  assert.equal(read(a), 6);
  assert.equal(a.inTransaction, false);
  db.exec('create table child(id int,foreign key(id) references t(id))');
  a.exec('begin;insert into child values (1)');
  b.query('delete from t');
  assert.throws(() => a.query('commit'), { code: 'ER_LOCK_DEADLOCK' });
  assert.equal(db.query('select * from child').rows.length, 0);
});
test('transaction callbacks isolate async work, roll back exceptions and protect transaction boundaries', async (t) => {
  const db = await setup(t);
  const v = await db.transaction(async (tx) => {
    tx.query('update t set n=2');
    await Promise.resolve();
    assert.equal(read(db), 1);
    return read(tx);
  });
  assert.equal(v, 2);
  assert.equal(read(db), 2);
  await assert.rejects(
    db.transaction((tx) => {
      tx.query('update t set n=3');
      throw new Error('cancel');
    }),
    /cancel/,
  );
  await assert.rejects(
    db.transaction((tx) => tx.query('create table unexpected(id int)')),
    { code: 'ER_NOT_SUPPORTED_YET' },
  );
  await assert.rejects(
    db.transaction((tx) => tx.query('commit')),
    { code: 'ER_NOT_SUPPORTED_YET' },
  );
  assert.equal(read(db), 2);
  const a = db.connect();
  a.exec('begin;update t set n=4;create table x(id int);rollback');
  assert.equal(read(db), 4);
});
test('disk snapshots persist committed state, bind one writer and detect corruption', async (t) => {
  const dir = await temp(t);
  const db = await MySQL.open(dir);
  t.after(() => db.close());
  db.exec('create table t(id bigint unsigned auto_increment primary key,b blob,v decimal(20,3));');
  db.query('insert into t values(?,?,?)', [
    9007199254740995n,
    Buffer.from([0, 255]),
    '12345678901234567.891',
  ]);
  await assert.rejects(MySQL.open(dir), /lock/);
  db.exec('begin;delete from t');
  await db.close();
  const reopened = await MySQL.open(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.queryArray('select * from t').rows, [
    [9007199254740995n, Buffer.from([0, 255]), '12345678901234567.891'],
  ]);
  assert.equal(reopened.query('insert into t(b) values(null)').insertId, 9007199254740996n);
  await reopened.close();
  const path = join(dir, 'catalog.bin'),
    bytes = await readFile(path);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(path, bytes);
  await assert.rejects(MySQL.open(dir), /checksum/);
  await assert.rejects(MySQL.open(dir), /checksum/);
});
test(
  'an abrupt process exit preserves committed state and releases the Linux lease',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const dir = await temp(t);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import { MySQL } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
 const db=await MySQL.open(process.argv[1]);
 db.exec('create table t(id int);insert into t values(1);begin;insert into t values(2)');
 process.kill(process.pid,'SIGKILL');
 `,
        dir,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const db = await MySQL.open(dir);
    t.after(() => db.close());
    assert.deepEqual(db.queryArray('select * from t').rows, [[1]]);
  },
);
test('the initial database name persists even before the first statement', async (t) => {
  const dir = await temp(t);
  const db = await MySQL.open(dir, { database: 'warehouse' });
  await db.close();
  const reopened = await MySQL.open(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.queryArray('select database()').rows, [['warehouse']]);
});

test('writers merge disjoint composite keys, inserts, deletes and savepoints', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(`CREATE TABLE item(region varchar(8), id int, value int unique, primary key(region,id));
    INSERT INTO item VALUES ('EU',1,10),('EU',2,20),('US',1,30)`);
  const a = db.connect(),
    b = db.connect();
  a.exec(
    "BEGIN; UPDATE item SET value=11 WHERE region='eu' AND id=1; SAVEPOINT s; DELETE FROM item WHERE id=2; ROLLBACK TO s",
  );
  b.exec(
    "BEGIN; UPDATE item SET value=21 WHERE id=2; DELETE FROM item WHERE region='US'; INSERT INTO item VALUES ('US',3,40); COMMIT",
  );
  a.exec("INSERT INTO item VALUES ('US',4,50); COMMIT");
  assert.deepEqual(db.queryArray('SELECT * FROM item ORDER BY region,id').rows, [
    ['EU', 1, 11],
    ['EU', 2, 21],
    ['US', 3, 40],
    ['US', 4, 50],
  ]);
  a.exec('BEGIN; UPDATE item SET value=90 WHERE id=1');
  b.exec('UPDATE item SET value=90 WHERE id=2');
  assert.throws(() => a.query('COMMIT'), { code: 'ER_LOCK_DEADLOCK' });
  assert.equal(db.queryArray('SELECT value FROM item WHERE id=1').rows[0][0], 11);
  a.exec("BEGIN; INSERT INTO item VALUES ('eU',7,71)");
  b.exec("INSERT INTO item VALUES ('EU',7,72)");
  assert.throws(() => a.query('COMMIT'), { code: 'ER_LOCK_DEADLOCK' });
});

test('schema replacement and overlapping row writes cannot resurrect a stale snapshot', async (t) => {
  const db = await setup(t),
    a = db.connect();
  for (const statement of [
    'UPDATE t SET n=3 WHERE id=1',
    'ALTER TABLE t MODIFY n BIGINT',
    'TRUNCATE TABLE t',
  ]) {
    a.exec('BEGIN; DELETE FROM t WHERE id=1; INSERT INTO other VALUES (4)');
    db.query(statement);
    assert.throws(() => a.query('COMMIT'), { code: 'ER_LOCK_DEADLOCK' });
    assert.deepEqual(db.queryArray('SELECT * FROM other').rows, []);
  }
  assert.deepEqual(db.queryArray('SELECT * FROM t').rows, []);
});

test('MODIFY converts rows, keeps indexes, validates references and publishes atomically', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE account(id SERIAL PRIMARY KEY, balance VARCHAR(20) UNIQUE); INSERT INTO account(balance) VALUES ('22'),('500')",
  );
  assert.throws(() => db.query('ALTER TABLE account MODIFY COLUMN balance TINYINT'), {
    code: 'ER_WARN_DATA_OUT_OF_RANGE',
  });
  assert.deepEqual(db.queryArray('SELECT balance FROM account ORDER BY id').rows, [['22'], ['500']]);
  db.exec(
    'ALTER TABLE account MODIFY balance BIGINT NOT NULL DEFAULT 0; INSERT INTO account(id) VALUES (DEFAULT)',
  );
  assert.deepEqual(db.queryArray('SELECT * FROM account ORDER BY id').rows, [
    [1, 22],
    [2, 500],
    [3, 0],
  ]);
  assert.throws(() => db.query('INSERT INTO account(balance) VALUES (22)'), { code: 'ER_DUP_ENTRY' });
  db.exec(
    'CREATE TABLE child(account_id BIGINT UNSIGNED, FOREIGN KEY(account_id) REFERENCES account(id))',
  );
  assert.throws(() => db.query('ALTER TABLE account MODIFY id INT UNSIGNED AUTO_INCREMENT'), {
    code: 'ER_CANNOT_ADD_FOREIGN',
  });
  db.exec('ALTER TABLE account ADD COLUMN memo VARCHAR(6)');
  assert.throws(() => db.query('ALTER TABLE account MODIFY memo VARCHAR(8) NOT NULL'), {
    code: 'ER_INVALID_USE_OF_NULL',
  });
});
