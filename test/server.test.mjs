import test from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { MySqlProtocolClient } from 'mysql-protocol';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MySQL } from '../dist/index.js';
const exec = promisify(execFile);

async function server(t) {
  const db = await MySQL.open();
  t.after(() => db.close());
  const options = { user: 'app', password: 'local-test', database: 'test', host: '127.0.0.1' };
  const server = await db.listen({
    multiStatements: true,
    authentication: {
      mode: 'password',
      getPassword: ({ user }) => (user === options.user ? options.password : null),
    },
  });
  return { db, options: { ...options, port: server.address().port } };
}
test('mysql2 text and binary protocols return native values, metadata, and MySQL errors', async (t) => {
  const { db, options } = await server(t);
  const client = await mysql.createConnection({
    ...options,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  t.after(() => client.destroy());
  await client.query(
    'create table t(id int auto_increment primary key,n bigint unsigned, b blob, v decimal(8,2), j json, s varchar(100) unique)',
  );
  const values = ['18446744073709551615', Buffer.from([255, 1, 0]), '6.20', '{"ok":true}', "hi';? 🌍"];
  const [r] = await client.execute('insert into t(n,b,v,j,s) values (?,?,?,?,?)', values);
  assert.equal(r.insertId, 1);
  assert.equal(r.affectedRows, 1);
  for (const mode of ['query', 'execute']) {
    const [rows, fields] = await client[mode]('select * from t where id=?', [1]);
    assert.deepEqual(rows, [
      { id: 1, n: values[0], b: values[1], v: '6.20', j: { ok: true }, s: values[4] },
    ]);
    assert.equal(fields[0].table, 't');
  }
  await assert.rejects(client.execute('insert into t(s) values (?)', [values[4]]), {
    errno: 1062,
    sqlState: '23000',
  });
  assert.equal((await client.query('select id from t'))[0][0].id, 1);
  assert.equal(db.query('select * from t').rows.length, 1);
  await client.end();
});
test('client transactions, reset, negotiated scripts, database selection and disconnect', async (t) => {
  const { db, options } = await server(t);
  const a = await mysql.createConnection({ ...options, multipleStatements: true });
  t.after(() => a.destroy());
  const b = await MySqlProtocolClient.connect({ ...options, allowPublicKeyRetrieval: true });
  t.after(() => b.close());
  await a.query('create table t(id int);insert into t values(1);create database side');
  await a.beginTransaction();
  await a.query('insert into t values(2)');
  assert.deepEqual(await b.queryRows('select * from t'), [{ id: 1 }]);
  await a.commit();
  assert.deepEqual(await b.queryRows('select * from t'), [{ id: 1 }, { id: 2 }]);
  await b.query('begin');
  await b.query('delete from t');
  await b.resetConnection();
  assert.equal(db.query('select * from t').rows.length, 2);
  await a.query('use side');
  assert.equal((await a.query('select database() as db'))[0][0].db, 'side');
  await a.beginTransaction();
  await a.query('delete from test.t');
  await a.end();
  assert.equal(db.query('select * from t').rows.length, 2);
});
test('installed MySQL CLI connects to the same data over TCP', async (t) => {
  try {
    await exec('mysql', ['--no-defaults', '--version']);
  } catch (e) {
    if (e.code === 'ENOENT') return t.skip('mysql CLI is optional');
    throw e;
  }
  const { db, options } = await server(t);
  db.exec("create table t(id int primary key,n varchar(10));insert into t values(1,'Ada')");
  const { stdout } = await exec(
    'mysql',
    [
      '--no-defaults',
      '--protocol=TCP',
      '-h',
      options.host,
      '-P',
      String(options.port),
      '-u',
      options.user,
      '-N',
      '-B',
      'test',
      '-e',
      'select id,n from t;',
    ],
    { env: { ...process.env, MYSQL_PWD: options.password }, timeout: 10000 },
  );
  assert.equal(stdout.trim(), '1\tAda');
});
