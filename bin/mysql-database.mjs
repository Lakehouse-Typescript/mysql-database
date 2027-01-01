#!/usr/bin/env node
import { parseArgs } from 'node:util';
import pkg from '../package.json' with { type: 'json' };

async function main() {
  const { values } = parseArgs({
    options: {
      data: { type: 'string' },
      database: { type: 'string' },
      port: { type: 'string', default: '3307' },
      user: { type: 'string', default: 'root' },
      execute: { type: 'string', short: 'e' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(`Usage: mysql-database [--data DIR] [--database NAME] [-e SQL] [--port PORT] [--user NAME]

  -e, --execute SQL  Run one script and exit
  -h, --help         Show this help
  --version          Print the installed version

Server mode listens on 127.0.0.1 and reads MYSQL_DATABASE_PASSWORD.

Example:
  mysql-database -e "SELECT 1"`);
    return;
  }
  if (values.version) return console.log(pkg.version);
  const { MySQL } = await import('../dist/index.js');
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
    throw error;
  }
}

main().catch((error) => {
  if (error.code?.startsWith('ERR_PARSE_ARGS_')) {
    console.error(`mysql-database: ${error.message}\nRun mysql-database --help for usage.`);
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
