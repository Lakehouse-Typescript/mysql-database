# MySQL Database TypeScript - Run SQL in Node.js and serve MySQL clients

Start each test with a fresh in-memory database, save tables on disk or share them with MySQL clients over TCP.

Node.js 22.15+ · [`mysql-database-typescript` on npm](https://www.npmjs.com/package/mysql-database-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

<a id="install"></a>

## Quick start

Try a query from the command line.

```sh
npm install mysql-database-typescript
npx mysql-database -e "SELECT 40 + 2 AS answer"
```

You’ll see one column, `answer`, with the value `42`.

## Try it from the checkout

Build from the repository root with `npm ci` and `npm run build`. To try the same query, use `node bin/mysql-database.mjs -e "SELECT 40 + 2 AS answer"`.

## Embed a database

Save this as `products.mjs` and run `node products.mjs`. One prepared statement finds products at or above a given price.

- A minimum of `4.00` returns Coffee at exactly `4.25`.
- Lower it to `3.50` and both products qualify, so the count is `2`.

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

## Transactions

Use `db.transaction(callback)` to commit a group of writes. [Transaction examples](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md#transactions) cover snapshot reads and retries.

## Connect with the MySQL CLI

[Start a local TCP server](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md#connect-with-the-mysql-cli) and connect to the same catalog with the `mysql` command.

## SQL coverage

Explore [joins, window functions and indexes](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md#sql-coverage) or the [embedded API](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md#embedded-api).

## Storage

Use `MySQL.open("./data")` to keep tables between runs. See [storage and backups](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md#storage).

## Command line

After `npm run build`, use `node bin/mysql-database.mjs --help` for options or `node bin/mysql-database.mjs --version` to check the version. The installed command is `mysql-database`.

Use `-e` for a single statement and `--data` to keep the database on disk. The [cache example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/independent-packages.md#cache-database-rows) checks a row through the SQL engine, the wire client and Redis.

## Run the example locally

After installing dependencies, run `npm run demo` from the repository root to try the [local example](examples/quickstart.mjs). At 4.00 the query returns Coffee. At 3.50 it matches both products.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `mysql-database`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `mysql-database` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/mysql-database" --version
```
