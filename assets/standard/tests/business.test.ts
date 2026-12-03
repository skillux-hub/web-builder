import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
test("public settings persist without administrator services", async () => {
  const temp = mkdtempSync(join(tmpdir(), "web-builder-public-"));
  process.env.DATABASE_URL = "file:" + join(temp, "test.db").replaceAll("\\", "/");
  let db: typeof import("../lib/db").db | undefined;
  let closeDb: typeof import("../lib/db").closeDb | undefined;
  let schema: typeof import("../lib/schema");
  try {
    execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], { env: process.env, stdio: "pipe" });
    ({ db, closeDb } = await import("../lib/db")); schema = await import("../lib/schema");
    const { settings } = await import("../lib/settings");
    await db.insert(schema.systemSettings).values({ key: "site", value: JSON.stringify({ seoTitle: "Persisted title" }) }).onConflictDoNothing();
    closeDb();
    assert.equal((await settings()).seoTitle, "Persisted title");
    const { extensionRoute } = await import("../lib/extension-routes");
    assert.equal(await extensionRoute(new Request("http://localhost/api/admin/session", { method: "POST" }), ["admin", "session"]), null);
  } finally { if (closeDb) closeDb(); rmSync(temp, { recursive: true, force: true }); }
});
