import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MySQL } from '../dist/index.js';

async function database(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mysql-sequence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function open() {
    const db = await MySQL.open(dir);
    t.after(() => db.close().catch(() => {}));
    return db;
  }
  const db = await open();
  db.exec(`CREATE TABLE orders(id INT AUTO_INCREMENT PRIMARY KEY, value INT UNIQUE);
    INSERT INTO orders(value) VALUES (5)`);
  return { db, open, dir };
}

test('a clean restart keeps allocated IDs and only committed rows', async (t) => {
  const { db, open, dir } = await database(t);
  const file = join(dir, 'catalog.bin');
  const lastCommit = await stat(file);
  db.exec('BEGIN; INSERT INTO orders(value) VALUES (6); ROLLBACK');
  assert.equal((await stat(file)).ino, lastCommit.ino);
  await db.close();

  const reopened = await open();
  assert.deepEqual(reopened.queryArray('SELECT * FROM orders').rows, [[1, 5]]);
  assert.equal(reopened.query('INSERT INTO orders(value) VALUES (7)').insertId, 3);
  assert.throws(() => reopened.query('INSERT INTO orders(value) VALUES (7)'), { code: 'ER_DUP_ENTRY' });
  await reopened.close();

  const again = await open();
  assert.equal(again.query('INSERT INTO orders(value) VALUES (8)').insertId, 5);
  const beforeClose = await stat(file);
  await again.close();
  assert.equal((await stat(file)).ino, beforeClose.ino);
});

test('session and callback rollbacks preserve independent counters including wide IDs', async (t) => {
  const { db, open } = await database(t);
  db.exec(
    'CREATE TABLE logs(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY) AUTO_INCREMENT=9007199254740995',
  );
  await assert.rejects(
    db.transaction((session) => {
      session.exec('INSERT INTO logs VALUES (NULL); INSERT INTO orders(value) VALUES (6)');
      throw new Error('cancel');
    }),
    /cancel/,
  );
  const other = db.connect();
  other.exec('BEGIN; INSERT INTO orders(value) VALUES (7); INSERT INTO logs VALUES (NULL)');
  await db.close();
  const reopened = await open();
  assert.deepEqual(reopened.queryArray('SELECT * FROM orders').rows, [[1, 5]]);
  assert.deepEqual(reopened.queryArray('SELECT * FROM logs').rows, []);
  assert.equal(reopened.query('INSERT INTO orders(value) VALUES (8)').insertId, 4);
  assert.equal(reopened.query('INSERT INTO logs VALUES (NULL)').insertId, 9007199254740997n);
});

test('an old transaction cannot advance the replacement counter after TRUNCATE', async (t) => {
  const { db, open } = await database(t);
  const other = db.connect();
  other.exec('BEGIN; INSERT INTO orders(value) VALUES (6)');
  db.exec('TRUNCATE TABLE orders');
  other.exec('INSERT INTO orders(value) VALUES (7); ROLLBACK');
  await db.close();
  const reopened = await open();
  assert.equal(reopened.query('INSERT INTO orders(value) VALUES (8)').insertId, 1);
});

test('a failed final flush reports the error and releases the directory', async (t) => {
  const { db, open, dir } = await database(t);
  db.exec('BEGIN; INSERT INTO orders(value) VALUES (6); ROLLBACK');
  const moved = dir + '-moved';
  await rename(dir, moved);
  try {
    await assert.rejects(db.close(), { code: 'ENOENT' });
  } finally {
    await rename(moved, dir);
  }
  const reopened = await open();
  assert.deepEqual(reopened.queryArray('SELECT * FROM orders').rows, [[1, 5]]);
});
