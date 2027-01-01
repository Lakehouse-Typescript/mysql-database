import {
  createMySqlProtocolServer,
  MySqlColumnType,
  type MySqlProtocolServer,
  type MySqlProtocolServerOptions,
  type MySqlSessionContext,
} from 'mysql-protocol';
import { Engine, Session, type QueryResult } from './engine.js';
import { storage } from './storage.js';
import { like } from './expressions.js';
import { version, type Parameter, type Value } from './model.js';

export { MySqlError, MySqlColumnType } from 'mysql-protocol';
export type { Value, Parameter, ResultSet, Row } from './model.js';
export type { PreparedStatement, QueryResult, Session } from './engine.js';
export type ServerOptions = Omit<
  MySqlProtocolServerOptions,
  | 'execute'
  | 'describe'
  | 'listFields'
  | 'onConnect'
  | 'onResetConnection'
  | 'onClose'
  | 'allowLocalInfile'
  | 'replicateBinlog'
  | 'serverVersion'
>;
export interface OpenOptions {
  database?: string;
}

export class MySQL {
  #engine: Engine;
  #session: Session;
  #servers = new Set<MySqlProtocolServer>();
  #closing?: Promise<void>;
  private constructor(engine: Engine, db: string) {
    this.#engine = engine;
    this.#session = new Session(engine, db);
  }
  static async open(path = ':memory:', options: OpenOptions = {}) {
    if (!path || options.database === '')
      throw new TypeError('Expected a database path and a nonempty database name');
    const disk = path === ':memory:' || path === 'memory://' ? undefined : await storage(path);
    try {
      const engine = new Engine(disk, options.database);
      const db =
        options.database ??
        (engine.state.has('test') ? 'test' : (engine.state.keys().next().value ?? ''));
      return new MySQL(engine, db);
    } catch (e) {
      await disk?.close();
      throw e;
    }
  }
  connect(database = this.#session.database) {
    this.#engine.check();
    return new Session(this.#engine, database);
  }
  query<R = Record<string, Value>>(sql: string, parameters: readonly Parameter[] = []): QueryResult<R> {
    return this.#session.query<R>(sql, parameters);
  }
  prepare<R = Record<string, Value>>(sql: string) {
    return this.#session.prepare<R>(sql);
  }
  queryArray(sql: string, parameters: readonly Parameter[] = []) {
    return this.#session.queryArray(sql, parameters);
  }
  exec(sql: string) {
    return this.#session.exec(sql);
  }
  transaction<T>(fn: (session: Session) => T | Promise<T>) {
    return this.connect().managed(fn);
  }
  async listen(options: ServerOptions) {
    this.#engine.check();
    const sessions = new Map<number, Session>();
    const remove = (context: Readonly<MySqlSessionContext>) => {
      sessions.get(context.connectionId)?.close();
      sessions.delete(context.connectionId);
    };
    const session = (context: MySqlSessionContext) => {
      let s = sessions.get(context.connectionId);
      if (!s) {
        s = new Session(this.#engine, context.database, context.user, context.connectionId);
        sessions.set(context.connectionId, s);
      } else if (context.database !== s.database) s.selectDatabase(context.database);
      return s;
    };
    const server = createMySqlProtocolServer({
      host: '127.0.0.1',
      port: 0,
      ...options,
      serverVersion: version,
      onConnect(context) {
        session(context);
      },
      onClose: remove,
      onResetConnection: remove,
      describe({ sql, context }) {
        const { count, columns } = session(context).describe(sql);
        return { parameterTypes: Array(count).fill(MySqlColumnType.VarString), columns };
      },
      listFields({ table, wildcard, context }) {
        return session(context)
          .fields(table)
          .filter((f) => !wildcard || like(f.name, wildcard));
      },
      execute({ context, input, signal, foundRowsRequested, multiStatementsEnabled }) {
        signal.throwIfAborted();
        const s = session(context);
        try {
          const sets = s.run(
            input.sql,
            input.parameters,
            input.mode === 'query' && multiStatementsEnabled,
            foundRowsRequested,
          );
          return sets.length === 1 ? sets[0] : sets;
        } finally {
          context.database = s.database;
          context.statusFlags = s.status;
        }
      },
    });
    this.#servers.add(server);
    try {
      await server.listen();
      return server;
    } catch (e) {
      this.#servers.delete(server);
      await server.close();
      throw e;
    }
  }
  close() {
    if (!this.#closing) {
      this.#engine.closed = true;
      this.#session.close();
      this.#closing = Promise.all([...this.#servers].map((server) => server.close()))
        .then(() => {})
        .finally(async () => {
          this.#servers.clear();
          await this.#engine.storage?.close();
        });
    }
    return this.#closing;
  }
  [Symbol.asyncDispose]() {
    return this.close();
  }
}
export { isMySqlError } from './error-catalog.js';
