import { defineConfig } from "drizzle-kit";

const databaseUrl = process.env.DATABASE_URL || "file:./data.sqlite";

export default defineConfig({
  dialect: "sqlite",
  schema: "./lib/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: databaseUrl.startsWith("file:") ? databaseUrl.slice(5) : databaseUrl,
  },
});
