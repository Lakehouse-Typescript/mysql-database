import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { Catalog, Table } from './model.js';

const magic = Buffer.from('MYSQLTS\x01');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
export interface Storage {
  read(): Catalog | undefined;
  write(state: Catalog): void;
  close(): Promise<void>;
}

// A kernel-owned endpoint releases the single-writer lease even on abrupt exit.
async function lease(dir: string) {
  const id = createHash('sha256').update(dir).digest('hex');
  const socket =
    process.platform === 'linux'
      ? '\0mysql-ts-' + id
      : process.platform === 'win32'
        ? '\\\\.\\pipe\\mysql-ts-' + id
        : join(dir, '.mysql-database.lock');
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e) =>
      reject(new Error('Cannot lock database directory ' + dir, { cause: e })),
    );
    server.listen(socket, () => resolve());
  });
  server.unref();
  return () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}
export async function storage(path: string): Promise<Storage> {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const dir = realpathSync(path),
    file = join(dir, 'catalog.bin');
  const release = await lease(dir);
  // Transactions share sequence counters with the committed snapshot. A
  // rollback can advance a counter while leaving every committed row intact.
  let committed: Catalog | undefined;
  const counters = new Map<Table['sequence'], bigint>();
  function remember(state: Catalog) {
    committed = state;
    counters.clear();
    for (const tables of state.values())
      for (const { sequence } of tables.values()) counters.set(sequence, sequence.next);
  }
  const disk: Storage = {
    async close() {
      try {
        if (committed) {
          for (const [sequence, saved] of counters) {
            if (sequence.next === saved) continue;
            disk.write(committed);
            break;
          }
        }
      } finally {
        await release();
      }
    },
    read() {
      let bytes: Buffer;
      try {
        bytes = readFileSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      const payload = bytes.subarray(magic.length + 32);
      if (
        !bytes.subarray(0, magic.length).equals(magic) ||
        !digest(payload).equals(bytes.subarray(magic.length, magic.length + 32))
      )
        throw new Error('Invalid catalog version or checksum in ' + file);
      const state = deserialize(payload);
      if (!(state instanceof Map)) throw new Error('Invalid catalog in ' + file);
      remember(state);
      return state;
    },
    write(state) {
      // A failed commit can leave the on-disk outcome uncertain. Never
      // overwrite it with the older snapshot during shutdown.
      committed = undefined;
      const tmp = join(dir, '.catalog-' + randomUUID() + '.tmp');
      const payload = serialize(state);
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        try {
          writeFileSync(fd, Buffer.concat([magic, digest(payload), payload]));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, file);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      if (process.platform !== 'win32') {
        const directory = openSync(dir, 'r');
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
      remember(state);
    },
  };
  return disk;
}
