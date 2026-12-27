import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import type { Config } from './config.js';
import { getMigrations, type Dialect } from './migrations.js';

pg.types.setTypeParser(20, (value: string) => Number(value));

export interface RunResult {
  changes: number;
}

export interface Db {
  readonly dialect: Dialect;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  run(sql: string, params?: unknown[]): Promise<RunResult>;
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function normalizeRow<T>(row: unknown): T {
  return { ...(row as Record<string, unknown>) } as T;
}

function bindParams(params: unknown[]): unknown[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  });
}

function toPgSql(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

// In-process writer queue for SQLite. Concurrent BEGIN IMMEDIATE calls on separate
// connections can form a lock convoy in node:sqlite; serializing writers in this
// process avoids that while WAL still allows reads from other connections.
let sqliteWriteTail: Promise<void> = Promise.resolve();

async function withSqliteWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = sqliteWriteTail;
  let release!: () => void;
  sqliteWriteTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

function makeSqliteDb(database: DatabaseSync): Db {
  return {
    dialect: 'sqlite',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const rows = database.prepare(sql).all(...(bindParams(params) as never[]));
      return rows.map((row) => normalizeRow<T>(row));
    },
    async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      const row = database.prepare(sql).get(...(bindParams(params) as never[]));
      return row ? normalizeRow<T>(row) : undefined;
    },
    async run(sql: string, params: unknown[] = []): Promise<RunResult> {
      const result = database.prepare(sql).run(...(bindParams(params) as never[]));
      return { changes: Number(result.changes) };
    },
    async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      return withSqliteWriteLock(async () => {
        // Every SQLite transaction runs on its own connection so concurrent handlers
        // cannot interleave statements inside one BEGIN IMMEDIATE block.
        const file = (database as unknown as { location?: () => string }).location?.();
        if (!file || file === ':memory:') {
          database.exec('BEGIN IMMEDIATE');
          try {
            const result = await fn(makeSqliteDb(database));
            database.exec('COMMIT');
            return result;
          } catch (error) {
            database.exec('ROLLBACK');
            throw error;
          }
        }
        const txDb = new DatabaseSync(file);
        txDb.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;');
        txDb.exec('BEGIN IMMEDIATE');
        try {
          const result = await fn(makeSqliteDb(txDb));
          txDb.exec('COMMIT');
          return result;
        } catch (error) {
          txDb.exec('ROLLBACK');
          throw error;
        } finally {
          txDb.close();
        }
      });
    },
    async close(): Promise<void> {
      database.close();
    },
  };
}

function makePgDb(client: pg.Pool | pg.PoolClient): Db {
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const result = await client.query(toPgSql(sql), bindParams(params));
      return result.rows.map((row) => normalizeRow<T>(row));
    },
    async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      const result = await client.query(toPgSql(sql), bindParams(params));
      return result.rows[0] ? normalizeRow<T>(result.rows[0]) : undefined;
    },
    async run(sql: string, params: unknown[] = []): Promise<RunResult> {
      const result = await client.query(toPgSql(sql), bindParams(params));
      return { changes: result.rowCount ?? 0 };
    },
    async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      if (client instanceof pg.Pool) {
        const connection = await client.connect();
        try {
          await connection.query('BEGIN');
          const result = await fn(makePgDb(connection));
          await connection.query('COMMIT');
          return result;
        } catch (error) {
          await connection.query('ROLLBACK');
          throw error;
        } finally {
          connection.release();
        }
      }
      await client.query('BEGIN');
      try {
        const result = await fn(makePgDb(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    },
    async close(): Promise<void> {
      // Closing is handled by the owning pool.
    },
  };
}

export async function openDb(config: Config): Promise<Db> {
  if (config.dbDriver === 'postgres') {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    await pool.query('SELECT 1');
    return {
      ...makePgDb(pool),
      async close() {
        await pool.end();
      },
    };
  }

  if (config.sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
  }
  const database = new DatabaseSync(config.sqlitePath);
  database.exec(
    'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000; PRAGMA synchronous = NORMAL;',
  );
  return makeSqliteDb(database);
}

export async function migrateDb(db: Db): Promise<void> {
  await db.run(
    `CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`,
  );
  if (db.dialect === 'postgres') {
    await db.query('SELECT pg_advisory_lock(727274001)');
  }
  try {
    const applied = await db.query<{ name: string }>('SELECT name FROM schema_migrations');
    const appliedNames = new Set(applied.map((row) => row.name));
    for (const migration of getMigrations(db.dialect)) {
      if (appliedNames.has(migration.name)) continue;
      await db.tx(async (tx) => {
        for (const statement of migration.statements) {
          await tx.run(statement);
        }
        await tx.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', [
          migration.name,
          new Date().toISOString(),
        ]);
      });
    }
  } finally {
    if (db.dialect === 'postgres') {
      await db.query('SELECT pg_advisory_unlock(727274001)');
    }
  }
}
