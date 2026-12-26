#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { MySQL } from '../dist/index.js';

const { values } = parseArgs({
  options: {
    data: { type: 'string' },
    database: { type: 'string' },
    port: { type: 'string', default: '3307' },
    user: { type: 'string', default: 'root' },
    execute: { type: 'string', short: 'e' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(`mysql-database [--data DIR] [--database NAME] [-e SQL] [--port PORT] [--user NAME]
Use -e for one script. Server mode listens on 127.0.0.1 and reads MYSQL_DATABASE_PASSWORD.`);
  process.exit(0);
}
const db = await MySQL.open(values.data, { database: values.database });
try {
  if (values.execute !== undefined) {
    for (const set of db.exec(values.execute)) {
      if (set.columns.length) {
        console.log(set.columns.map((c) => c.name).join('\t'));
        for (const row of set.rows)
          console.log(
            row
              .map((v) =>
                v === null
                  ? 'NULL'
                  : v instanceof Uint8Array
                    ? '0x' + Buffer.from(v).toString('hex')
                    : String(v),
              )
              .join('\t'),
          );
      } else console.log('Query OK, ' + set.affectedRows + ' row(s) affected');
    }
    await db.close();
  } else {
    const password = process.env.MYSQL_DATABASE_PASSWORD;
    if (!password) throw new Error('Set MYSQL_DATABASE_PASSWORD for server mode');
    const server = await db.listen({
      port: Number(values.port),
      authentication: {
        mode: 'password',
        getPassword: ({ user }) => (user === values.user ? password : null),
      },
    });
    console.log('Listening on 127.0.0.1:' + server.address().port);
    const stop = () =>
      db.close().catch((e) => {
        console.error(e.message);
        process.exitCode = 1;
      });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
} catch (error) {
  await db.close();
  console.error(error.message);
  process.exitCode = 1;
}
