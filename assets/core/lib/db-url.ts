import { resolve } from "node:path";

/** Resolve the local SQLite file path against the project root. */
export function databasePath(): string {
  const raw = process.env.DATABASE_URL || "file:./data.sqlite";
  if (!raw.startsWith("file:")) {
    throw new Error("This local foundation requires a SQLite file URL");
  }
  return resolve(raw.slice(5));
}

export function databaseUrl(): string {
  return "file:" + databasePath().replaceAll("\\", "/");
}
