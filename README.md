# MySQL Database TypeScript — Embedded SQL for Node.js

Run MySQL-style queries in memory or on disk. Use prepared statements in your application, share a local database with a MySQL client over TCP or create a fresh database for each integration test.

Node.js 22.15+ · [`mysql-database-typescript` on npm](https://www.npmjs.com/package/mysql-database-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/mysql-database/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

<a id="install"></a>

## Quick start

```sh
npm install mysql-database-typescript
npx mysql-database -e "SELECT 40 + 2 AS answer"
```

The CLI prints `answer` and `42`.

## Try it from the checkout

For the source build, run `npm ci` and `npm run build`, then `node bin/mysql-database.mjs -e "SELECT 40 + 2 AS answer"`.

## Embed a database

Save this as `products.mjs` and run `node products.mjs`. The first lookup returns Coffee at the exact decimal price `4.25`. The second matches both products.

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
