# MySQL database API, transactions and storage

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Embedded API](#embedded-api) · [Transactions](#transactions) · [Connect with the MySQL CLI](#connect-with-the-mysql-cli) · [SQL coverage](#sql-coverage) · [Storage](#storage)

## Embedded API

Start with the [prepared statement example](README.md#embed-a-database). The following examples assume you have an open `db` handle.

`MySQL.open()` starts in memory with a database named `test`. Use
`MySQL.open('./data', { database: 'shop' })` to initialize a directory with a
database named `shop`. On subsequent opens, the option selects an existing database.

| Method | Use |
| --- | --- |
| `query(sql, values)` | Execute one statement. Read `rows` by column name, plus `columns`, `affectedRows`, `insertId`, and `warningCount`. |
| `queryArray(sql, values)` | Read rows by position, including duplicate column names. |
| `prepare(sql)` | Reuse a parsed statement with `query(values)` or `queryArray(values)`. |
| `exec(script)` | Run a trusted SQL script and receive one positional result per statement. |
| `connect(database?)` | Open a separate session with its own variables and transaction. |
| `transaction(callback)` | Run a callback in its own session, committing on success and rolling back on error. |
| `listen(options)` | Start a classic-protocol server backed by the same database. |
| `close()` | Close servers, discard pending transactions, and release the data directory. |

Use distinct column names for object rows. Both `query()` and prepared `query()` report
`ER_DUP_FIELDNAME` for repeated names. Use `AS` to name each value or `queryArray()`
to keep every column in order. When two different columns share a name, qualify
the reference in `HAVING` or `ORDER BY`, for example `ORDER BY orders.id`.

Bind a `Buffer` or `Uint8Array` to look up an indexed `BINARY` or `VARBINARY` key.
Equality lookups and joins between binary keys use the exact bytes, including
zero padding. For example, `db.query('SELECT id FROM receipts WHERE k = ?', [key])`
matches the visible bytes of a sliced key. Use `EXPLAIN SELECT` to see the chosen index.

Embedded statements run synchronously. Opening, closing, listening, and transaction callbacks
return promises. A prepared statement lives as long as its session.

Bind strings, finite numbers, bigints, booleans, dates, byte arrays, and `null` with `?`.
Use strings for exact decimal inputs, `bigint` for large integers, and `JSON.stringify` for JSON documents.
The embedded API returns decimals and temporal values as strings, large integers as bigints,
binary data as copied buffers, and JSON as text. Dates use UTC. TypeScript callers can provide
a row type with `db.query<{ id: number }>('SELECT id FROM products')`.

### Keep order IDs and prices exact

Bind a large ID as a `bigint`. JSON constructors write it as a numeric token,
and `->>` reads the exact digits as text. Use `jsonStrings: true` with mysql2
to receive the complete JSON text for parsing in your application.

```js
db.exec('CREATE TABLE receipts (doc JSON)');
db.query("INSERT INTO receipts VALUES (JSON_OBJECT('id', ?, 'price', 12.50))", [
  9007199254740993n,
]);
const { rows } = db.query("SELECT doc, doc->>'$.id' AS id FROM receipts");
// [{ doc: '{"id":9007199254740993,"price":12.50}', id: '9007199254740993' }]
```

`JSON_EXTRACT(doc, '$.id', '$.price')` collects matching paths in argument order.
`JSON_ARRAYAGG(doc)` embeds the original documents in a single array.
For numeric reports, `UNION` combines integers and decimals at a common scale.
`SELECT 10.00 AS price UNION SELECT 2 UNION SELECT 2.0 ORDER BY 1` returns
`2.00` and `10.00` in numeric order.

### Page through an ordered snapshot

Bind a nonnegative integer for each page size and offset. Both the embedded API and
the MySQL binary protocol accept page bounds at execution time.

```js
const page = db.prepare('SELECT id, name FROM products ORDER BY id LIMIT ? OFFSET ?');
const first = page.query([100, 0]);
const second = page.query([100, 100]);
```

For a consistent view across writes, issue the page queries in one transaction.
A direct column projection ordered by a primary key column reuses the sorted rows
of that snapshot across pages. Use a unique ordering to keep page boundaries stable.

## Transactions

```js
await db.transaction(async (tx) => {
  const sale = tx.query('UPDATE products SET price = price - ? WHERE id = ?', ['0.25', 1]);
  if (sale.affectedRows !== 1) throw new Error('Expected one product');
});
```

Use the callback session for every statement in the transaction. Run schema changes separately.
For manual control, use `BEGIN`, `SAVEPOINT`, `ROLLBACK TO`, `RELEASE SAVEPOINT`, `COMMIT`,
and `ROLLBACK` through one session. DDL implicitly commits the current manual transaction.
Auto-increment values stay reserved after rollback. A normal `close()` saves outstanding
reservations with the committed rows so the next session continues at the same counter.
After an abrupt exit, the last completed disk snapshot supplies the counters.

Readers keep a snapshot. Concurrent writers can merge changes to separate tables or distinct
primary keys in the same table. At commit the engine checks row versions, unique keys and
foreign keys. Overlapping writes, conflicting keys, concurrent schema changes and concurrent
writes to a table without a primary key raise `ER_LOCK_DEADLOCK` (1213, SQLSTATE 40001).
Retry the transaction with a fresh snapshot.

## Connect with the MySQL CLI

Choose a password in the terminal running the server.

```sh
read -rs MYSQL_DATABASE_PASSWORD
export MYSQL_DATABASE_PASSWORD
node bin/mysql-database.mjs --data ./data --database shop --user app --port 3307
```

In a second terminal, connect with the same password.

```sh
mysql --protocol=TCP -h 127.0.0.1 -P 3307 -u app -p shop
```

The CLI listens on loopback. For an embedded server, pass an authentication callback.
Each authenticated connection receives full SQL access to the catalog. Use a trusted
local environment. The programmatic server also accepts TLS options.

```js
const server = await db.listen({
  host: '127.0.0.1',
  port: 0,
  authentication: {
    mode: 'password',
    getPassword: ({ user }) =>
      user === 'app' ? process.env.MYSQL_DATABASE_PASSWORD || null : null,
  },
});
console.log(server.address());
```

A port of `0` chooses an available port. Call `await server.close()` to stop just
the listener, or `await db.close()` to close everything.

## SQL coverage

| Area | Implemented examples |
| --- | --- |
| Schema | Databases, tables, `CREATE TABLE LIKE`, column additions, renames and `MODIFY COLUMN` conversions, `SERIAL`, primary and unique keys, secondary indexes, foreign keys, checks, defaults, auto-increment |
| Writes | Multi-row `INSERT`, `INSERT SELECT`, duplicate-key updates, duplicate skipping with `INSERT IGNORE`, `REPLACE`, ordered and limited updates and deletes |
| Reads | Joins, correlated subqueries, derived tables, nonrecursive CTEs, grouping, aggregates, `HAVING`, unions, sorting, limits and offsets |
| Analytics | Ranking, `LAG`, `LEAD`, first and last values, running and partition aggregates, peer groups and unbounded-preceding row frames |
| Expressions | Three-valued logic, `CASE`, exact decimals, string and date functions, simple JSON paths, byte literals and session variables |
| Discovery | `SHOW TABLES`, `SHOW CREATE TABLE`, `DESCRIBE`, `SHOW INDEX`, `EXPLAIN`, and selected `information_schema` tables |
| Clients | Text and binary prepared queries, connection reset, selected databases, multi-statement negotiation, MySQL error codes and SQLSTATE |

`HAVING` filters groups before the window functions run. For example, this report
ranks only customers whose purchases total at least 500 cents.

```sql
SELECT customer_id, SUM(cents) AS spent,
       RANK() OVER (ORDER BY SUM(cents) DESC) AS spending_rank
FROM orders
GROUP BY customer_id
HAVING spent >= 500
ORDER BY spending_rank, customer_id;
```

The engine targets the MySQL 8 operations above. Text comparisons use case folding and accent removal. The protocol version identifies the compatibility target. For InnoDB files, row-level locking, server grants, stored routines, triggers, replication or exact MySQL collation and SQL mode behavior, use MySQL Server.

## Storage

Keep the working set in memory and grant one process ownership of each data directory.
A disk commit writes a checksummed snapshot to a temporary file, flushes it, and atomically
renames it to `catalog.bin`. On Linux the engine also flushes the directory and uses a
process-lifetime socket lock. Use a local filesystem and group writes in transactions
to amortize the full snapshot cost. Back up a closed database by copying its directory.
The snapshot format belongs to this package.

## Handle errors

Import `isMySqlError` from `mysql-database-typescript` or
`mysql-database-typescript/errors`. `isMySqlError(error, 'ER_DUP_ENTRY')`
narrows `error.code` to `'ER_DUP_ENTRY'`. Pass several values to match any of
them, or just `error` to match the class. Read `sqlState` for its SQLSTATE.

## Development

```sh
npm run check
npm run format:check
npm test
```

The tests exercise embedded statements, concurrent sessions, storage recovery, and MySQL
clients. The CLI interoperability test runs when the `mysql` executable is available.

For a local comparison with MySQL, set `MYSQL_REFERENCE_SOCKET` to an isolated server's
Unix socket. The comparison script creates a uniquely named scratch database, runs the
same statements against both engines, compares results and error codes, and drops
that scratch database on exit. It accepts `MYSQL_REFERENCE_USER` and
`MYSQL_REFERENCE_PASSWORD` for the reference account.

```sh
MYSQL_REFERENCE_SOCKET=/path/to/mysql.sock npm run test:reference
```

### Compare concurrent transactions

Start two writers from the same snapshot. The transaction suite checks that
changes to independent tables merge and overlapping changes surface a
conflict. It also covers savepoints and rollback on exceptions.

```sh
npm run build
node --test test/transactions.test.mjs
```

## Compare a Drizzle migration with MySQL 8

The optional [Drizzle scenario](tools/drizzle.mjs) uses mysql2 to run two migrations twice,
checks the journal, then compares a rolled-back transfer and a successful commit.
Use a local reference account that can create and drop a temporary database.

```sh
npm install --no-save --package-lock=false 'drizzle-orm@>=0.30'
MYSQL_REFERENCE_SOCKET=/path/to/mysql.sock npm run test:drizzle
```

For a column change, supply the complete definition, including the desired default and
nullability. `ALTER TABLE accounts MODIFY COLUMN balance BIGINT NOT NULL DEFAULT 0`
converts the existing rows and validates keys before publishing the table.
