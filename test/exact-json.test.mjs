import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MySQL } from '../dist/index.js';

test('JSON storage and path reads keep adjacent IDs distinct through a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mysql-json-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ids = [-9223372036854775808n, 9007199254740992n, 9007199254740993n, 18446744073709551615n];
  const db = await MySQL.open(dir);
  try {
    db.query('CREATE TABLE events (doc JSON)');
    const insert = db.prepare('INSERT INTO events VALUES (?)');
    for (const id of ids) insert.query([`{"ids":[${id}],"name":"${id}"}`]);
    assert.throws(() => db.query('UPDATE events SET doc=?', ['{"id":1e888}']), {
      code: 'ER_INVALID_JSON_TEXT',
    });
  } finally {
    await db.close();
  }
  const saved = await MySQL.open(dir);
  t.after(() => saved.close());
  const sql = `SELECT doc, doc->'$.ids' AS ids, doc->>'$.ids[0]' AS id,
    JSON_EXTRACT(doc, '$.name') AS label FROM events`;
  assert.deepEqual(
    saved.queryArray(sql).rows,
    ids.map((id) => [`{"ids":[${id}],"name":"${id}"}`, `[${id}]`, String(id), `"${id}"`]),
  );
  assert.deepEqual(saved.queryArray("SELECT COUNT(DISTINCT doc->>'$.ids[0]') FROM events").rows, [[4]]);
});

test('JSON constructors preserve numeric types, decimal scale, document values and quoted strings', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  db.exec(`CREATE TABLE orders (id BIGINT UNSIGNED, price DECIMAL(25,4), meta JSON);
    INSERT INTO orders VALUES (9007199254740993,123456789012345678.1234,'{"ok":true}'),
      (18446744073709551615,5,NULL)`);
  assert.deepEqual(
    db.queryArray(`SELECT JSON_ARRAYAGG(JSON_OBJECT('id',id,'price',price,'meta',meta)),
     JSON_ARRAYAGG(id), JSON_ARRAYAGG(price), JSON_ARRAYAGG(meta) FROM orders`).rows,
    [
      [
        '[{"id":9007199254740993,"price":123456789012345678.1234,"meta":{"ok":true}},{"id":18446744073709551615,"price":5.0000,"meta":null}]',
        '[9007199254740993,18446744073709551615]',
        '[123456789012345678.1234,5.0000]',
        '[{"ok":true},null]',
      ],
    ],
  );
  assert.deepEqual(
    db.queryArray(
      `WITH q AS (SELECT JSON_OBJECT('id', ?) AS doc)
    SELECT JSON_ARRAY(doc, doc->'$.id', doc->>'$.id', ?, JSON_ARRAY(1.20), NULL) FROM q`,
      [9007199254740993n, '{"id":1}'],
    ).rows,
    [['[{"id":9007199254740993},9007199254740993,"9007199254740993","{\\"id\\":1}",[1.20],null]']],
  );
  assert.throws(() => db.query('SELECT JSON_OBJECT(NULL, 1)'), { errno: 3158 });
  assert.deepEqual(
    db.queryArray(`SELECT JSON_ARRAY(TRUE,FALSE,1=1,2>3,1,0,NULL),
    JSON_ARRAY(IFNULL(JSON_ARRAY(2), JSON_ARRAY(3)), (SELECT JSON_OBJECT('x',2)))`).rows,
    [['[true,false,true,false,1,0,null]', '[[2],{"x":2}]']],
  );
});

test('JSON paths distinguish objects, array slots, missing members, SQL NULL and JSON null', async (t) => {
  const db = await MySQL.open();
  t.after(() => db.close());
  const doc = '{"x":[9007199254740993,null],"obj":{"rawJSON":3},"n":1.234567890123456789}';
  const get = db.prepare('SELECT JSON_EXTRACT(?, ?) AS v');
  for (const [path, expected] of [
    ['$.x[0].rawJSON', null],
    ['$.x.length', null],
    ['$.x[1]', 'null'],
    ['$.x[2]', null],
    ['$.obj.rawJSON', '3'],
    ['$.x[0][0]', '9007199254740993'],
    ['$.n', '1.234567890123456789'],
    ['$.missing', null],
    ['$', doc],
  ])
    assert.equal(get.query([doc, path]).rows[0].v, expected, path);
  assert.deepEqual(
    db.queryArray("SELECT JSON_VALID('1e888'),JSON_VALID('null'),JSON_VALID(NULL)").rows,
    [[0, 1, null]],
  );
  assert.deepEqual(
    db.queryArray(
      `SELECT JSON_EXTRACT(?, '$.x[1]', '$.missing', '$.x[0]', '$.x[1]'),
      JSON_EXTRACT(?, '$.missing', '$.x[4]')`,
      [doc, doc],
    ).rows,
    [['[null,9007199254740993,null]', null]],
  );
});
