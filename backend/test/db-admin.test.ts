import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Node 22.5+ is required for node:sqlite.
// @ts-ignore
import { DatabaseSync } from "node:sqlite";
import {
  backupDatabase,
  DatabaseAdminError,
  restoreDatabase,
  verifyDatabase,
} from "../src/db-admin.ts";
import { migrate } from "../src/server.ts";

function createDatabase(path: string, label: string) {
  const database = new DatabaseSync(path);
  migrate(database);
  database.prepare(
    "INSERT INTO checks(id,payload,created_at,expires_at) VALUES(?,?,?,?)",
  ).run(
    "00000000-0000-4000-8000-000000000001",
    JSON.stringify({ label }),
    "2026-12-20T00:00:00.000Z",
    "2026-12-21T00:00:00.000Z",
  );
  database.close();
}

function readLabel(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  const row = database.prepare("SELECT payload FROM checks").get() as
    | { payload: string }
    | undefined;
  database.close();
  assert.ok(row);
  return JSON.parse(row.payload).label;
}

test("backup and restore preserve verified data", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "offersignal-db-admin-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "offersignal.sqlite");
  const backupPath = join(directory, "backup.sqlite");
  createDatabase(databasePath, "Original");

  assert.deepEqual(
    await backupDatabase(databasePath, backupPath),
    { checks: 1 },
  );
  assert.deepEqual(verifyDatabase(backupPath), { checks: 1 });
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);

  const database = new DatabaseSync(databasePath);
  database.prepare("UPDATE checks SET payload=?").run(
    JSON.stringify({ label: "Changed" }),
  );
  database.close();

  await assert.rejects(
    () => restoreDatabase(backupPath, databasePath),
    /confirm-service-stopped/,
  );
  const restored = await restoreDatabase(backupPath, databasePath, true);
  assert.deepEqual(restored.details, { checks: 1 });
  assert.equal(readLabel(databasePath), "Original");
  assert.equal(readLabel(restored.safetyCopy), "Changed");
  assert.equal(statSync(restored.safetyCopy).mode & 0o777, 0o600);
});

test("backup refuses overwrite and invalid schema", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "offersignal-db-admin-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "offersignal.sqlite");
  const backupPath = join(directory, "backup.sqlite");
  createDatabase(databasePath, "Original");
  await backupDatabase(databasePath, backupPath);

  await assert.rejects(
    () => backupDatabase(databasePath, backupPath),
    /Refusing to overwrite/,
  );

  const invalidPath = join(directory, "invalid.sqlite");
  const invalid = new DatabaseSync(invalidPath);
  invalid.exec("CREATE TABLE unrelated (id INTEGER)");
  invalid.close();
  assert.throws(
    () => verifyDatabase(invalidPath),
    (error: unknown) => {
      return error instanceof DatabaseAdminError
        && /Missing required table/.test(error.message);
    },
  );
});

test("restore refuses a database with active sidecars", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "offersignal-db-admin-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "offersignal.sqlite");
  const backupPath = join(directory, "backup.sqlite");
  createDatabase(databasePath, "Current");
  createDatabase(backupPath, "Backup");
  writeFileSync(`${databasePath}-wal`, "active");
  chmodSync(`${databasePath}-wal`, 0o600);

  await assert.rejects(
    () => restoreDatabase(backupPath, databasePath, true),
    /sidecars exist/,
  );
});
