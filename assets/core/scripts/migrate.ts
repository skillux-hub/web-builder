import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { databasePath } from "../lib/db-url";

/**
 * Apply checked-in versioned SQL migrations to the local SQLite database.
 * The same SQL files are applied per-store to D1 by platform hosting.
 * Already-applied migrations are skipped by version; a checksum change for
 * an applied version is an error rather than a silent rewrite.
 */
const migrationsDir = join(process.cwd(), "drizzle");
const file = databasePath();
mkdirSync(dirname(file), { recursive: true });
const sqlite = new Database(file);
try {
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS __web_builder_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)",
  );
  const applied = new Map(
    (sqlite.prepare("SELECT version, checksum FROM __web_builder_migrations").all() as Array<{
      version: string;
      checksum: string;
    }>).map((row) => [row.version, row.checksum]),
  );
  const files = existsSync(migrationsDir)
    ? readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()
    : [];
  if (!files.length) throw new Error("No SQL migrations found in drizzle/");
  for (const name of files) {
    const version = name.replace(/\.sql$/, "");
    const sql = readFileSync(join(migrationsDir, name), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const previous = applied.get(version);
    if (previous) {
      if (previous !== checksum) {
        throw new Error(`Migration ${version} checksum changed after it was applied`);
      }
      continue;
    }
    const apply = sqlite.transaction(() => {
      sqlite.exec(sql);
      sqlite
        .prepare(
          "INSERT INTO __web_builder_migrations (version, checksum, applied_at) VALUES (?, ?, ?)",
        )
        .run(version, checksum, Date.now());
    });
    apply();
    console.log(`Applied migration ${version}`);
  }
} finally {
  sqlite.close();
}
