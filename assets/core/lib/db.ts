import "dotenv/config";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { databasePath } from "./db-url";
import * as schema from "./schema";

/**
 * Local/self-hosted database adapter: Drizzle + better-sqlite3.
 * Platform hosting replaces only this file in its staging copy with the
 * Drizzle D1 adapter; schema and business code stay the same.
 */
type Db = BetterSQLite3Database<typeof schema>;

let sqlite: Database.Database | null = null;
let client: Db | null = null;

function createClient(): Db {
  if (client) return client;
  const file = databasePath();
  mkdirSync(dirname(file), { recursive: true });
  sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  client = drizzle(sqlite, { schema });
  return client;
}

export const db: Db = new Proxy({} as Db, {
  get(_target, prop) {
    const current = createClient() as unknown as Record<string | symbol, unknown>;
    const value = current[prop];
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(current)
      : value;
  },
});

type BatchQuery = {
  config?: { returning?: unknown; fields?: unknown };
  run: () => unknown;
  all: () => unknown;
};

/**
 * Atomic multi-write helper. Locally this is one better-sqlite3 transaction;
 * the hosted D1 adapter implements the same contract with D1 batch().
 * Query builders must be executed synchronously here: awaiting a sync
 * builder would let the transaction commit before the statements run.
 */
export async function batch<T extends readonly unknown[]>(
  queries: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  if (!queries.length) return [] as never;
  createClient();
  const runAll = sqlite!.transaction((items: readonly unknown[]) =>
    items.map((item) => {
      const query = item as BatchQuery;
      return query.config?.returning || query.config?.fields
        ? query.all()
        : query.run();
    }),
  );
  return runAll(queries) as never;
}

export function closeDb(): void {
  sqlite?.close();
  sqlite = null;
  client = null;
}
