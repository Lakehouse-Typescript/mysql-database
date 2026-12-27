# MySQL Database — Embedded SQL for Node.js

Run MySQL-style SQL in a Node.js application or share a TypeScript database with MySQL clients over TCP. The embedded engine handles parsing, queries, and storage. The server uses `mysql-protocol` for the classic MySQL protocol.

[Quick start](#try-it-from-the-checkout) · [Embedded use](#embed-a-database) · [Features](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/FEATURES.md) · [Transactions](#transactions) · [MySQL CLI](#connect-with-the-mysql-cli) · [SQL coverage](#sql-coverage)

This package is designed for local applications, development, and integration tests.
Use Node.js 22.15 or newer.

## Try it from the checkout

```sh
npm ci
npm run build
node bin/mysql-database.mjs -e "SELECT 40 + 2 AS answer"
```

The command prints the heading `answer` and the value `42`, then exits.
In the same checkout, use the [embedded example](#embed-a-database) to try
prepared statements or [start a TCP server](#connect-with-the-mysql-cli) for a MySQL client.

Run `npm pack` in this directory to create a local package. In a consuming project,
install the resulting tarball with `npm install /path/to/mysql-database-typescript-0.1.0.tgz`.

## Embed a database

Save this as `products.mjs` and run `node products.mjs`. The prepared
insert runs twice with different values. Reuse the prepared price filter
to select Coffee at `'4.00'` and both products at `'3.50'`. Coffee's price
comes back as the exact string `'4.25'`.

```js
import { MySQL } from 'mysql-database-typescript';

const db = await MySQL.open();
try {
  db.exec(`
    CREATE TABLE products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(80) UNIQUE NOT NULL,
      price DECIMAL(10,2) NOT NULL CHECK (price >= 0)
    );
    CREATE INDEX prices ON products(price);
  `);

  const add = db.prepare('INSERT INTO products(name, price) VALUES (?, ?)');
  add.query(['Tea', '3.50']);
  add.query(['Coffee', '4.25']);

  const byPrice = db.prepare(
    'SELECT name, price FROM products WHERE price >= ? ORDER BY price',
  );
  console.log(byPrice.query(['4.00']).rows); // [{ name: 'Coffee', price: '4.25' }]
  console.log(byPrice.query(['3.50']).rows.length); // 2
} finally {
  await db.close();
}
```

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
to keep every column in order.

Embedded statements run synchronously. Opening, closing, listening, and transaction callbacks
return promises. A prepared statement lives as long as its session.

Bind strings, finite numbers, bigints, booleans, dates, byte arrays, and `null` with `?`.
Use strings for exact decimal inputs, `bigint` for large integers, and `JSON.stringify` for JSON documents.
The embedded API returns decimals and temporal values as strings, large integers as bigints,
binary data as copied buffers, and JSON as text. Dates use UTC. TypeScript callers can provide
a row type with `db.query<{ id: number }>('SELECT id FROM products')`.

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
Auto-increment allocation can leave gaps after rollback.

Readers keep a snapshot. Concurrent transactions that write different tables can merge.
When two writers change the same table, the later commit raises `ER_LOCK_DEADLOCK`
(1213, SQLSTATE 40001). Retry the whole transaction with a fresh snapshot.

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
| Schema | Databases, tables, `CREATE TABLE LIKE`, column additions and renames, primary and unique keys, secondary indexes, foreign keys, checks, defaults, auto-increment |
| Writes | Multi-row `INSERT`, `INSERT SELECT`, duplicate-key updates, duplicate skipping with `INSERT IGNORE`, `REPLACE`, ordered and limited updates and deletes |
| Reads | Joins, correlated subqueries, derived tables, nonrecursive CTEs, grouping, aggregates, `HAVING`, unions, sorting, limits and offsets |
| Analytics | Ranking, `LAG`, `LEAD`, first and last values, running and partition aggregates, peer groups and unbounded-preceding row frames |
| Expressions | Three-valued logic, `CASE`, exact decimals, string and date functions, simple JSON paths, byte literals and session variables |
| Discovery | `SHOW TABLES`, `SHOW CREATE TABLE`, `DESCRIBE`, `SHOW INDEX`, `EXPLAIN`, and selected `information_schema` tables |
| Clients | Text and binary prepared queries, connection reset, selected databases, multi-statement negotiation, MySQL error codes and SQLSTATE |

The engine implements a subset of MySQL 8 behavior. Choose MySQL Server for workloads
that require InnoDB files, row-level locking, server-side grants, stored routines, triggers,
replication, or exact MySQL collation and SQL mode behavior. Text comparisons here use
case folding and accent removal. The protocol version identifies the compatibility target.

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

## License

Apache License 2.0. See [LICENSE](LICENSE).
