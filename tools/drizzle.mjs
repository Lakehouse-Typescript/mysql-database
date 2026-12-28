// Opt-in comparison with a private MySQL 8 socket, separate from the unit tests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/mysql2';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { bigint, int, mysqlTable } from 'drizzle-orm/mysql-core';
import { eq } from 'drizzle-orm';
import mysql from 'mysql2/promise';
import { MySQL } from '../dist/index.js';

const migrationsFolder = fileURLToPath(new URL('./drizzle', import.meta.url));
const accounts = mysqlTable('accounts', {
  id: int('id').primaryKey().autoincrement(),
  balance: bigint('balance', { mode: 'number' }).notNull().default(0),
});

async function scenario(client) {
  const db = drizzle(client);
  await migrate(db, { migrationsFolder });
  await migrate(db, { migrationsFolder });
  const [journal] = await client.query('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id');
  assert.equal(journal.length, 2);
  const read = (session) => session.select().from(accounts).orderBy(accounts.id);
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.update(accounts).set({ balance: 5000000000 }).where(eq(accounts.id, 1));
      await tx.delete(accounts).where(eq(accounts.id, 2));
      assert.deepEqual(await read(tx), [{ id: 1, balance: 5000000000 }]);
      throw new Error('cancel transfer');
    }),
    /cancel transfer/,
  );
  const rollback = await read(db);
  assert.deepEqual(rollback, [
    { id: 1, balance: 10 },
    { id: 2, balance: 20 },
  ]);
  await db.transaction(async (tx) => {
    await tx.update(accounts).set({ balance: 5000000000 }).where(eq(accounts.id, 2));
    await tx.insert(accounts).values({});
  });
  const committed = await read(db);
  assert.deepEqual(committed, [
    { id: 1, balance: 10 },
    { id: 2, balance: 5000000000 },
    { id: 3, balance: 0 },
  ]);
  return { journal, rollback, committed };
}

const socketPath = process.env.MYSQL_REFERENCE_SOCKET;
if (!socketPath) throw new Error('Set MYSQL_REFERENCE_SOCKET to a local MySQL 8 socket');
const name = 'drizzle_' + randomUUID().replaceAll('-', '');
const ref = await mysql.createConnection({
  socketPath,
  user: process.env.MYSQL_REFERENCE_USER ?? 'root',
  password: process.env.MYSQL_REFERENCE_PASSWORD,
});
const local = await MySQL.open();
let created = false;
try {
  await ref.query('CREATE DATABASE ' + name);
  created = true;
  await ref.query('USE ' + name);
  const expected = await scenario(ref);
  const password = randomUUID();
  const server = await local.listen({
    authentication: { mode: 'password', getPassword: () => password },
  });
  const client = await mysql.createConnection({
    host: '127.0.0.1',
    port: server.address().port,
    database: 'test',
    user: 'app',
    password,
  });
  try {
    assert.deepEqual(await scenario(client), expected);
    console.log('Drizzle migrations, rerun, rollback and commit matched MySQL');
  } finally {
    await client.end();
  }
} finally {
  await local.close();
  try {
    if (created) await ref.query('DROP DATABASE ' + name);
  } finally {
    await ref.end();
  }
}
