import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Node 22.5+ is required for node:sqlite.
// @ts-ignore
import { backup, DatabaseSync } from "node:sqlite";

const REQUIRED_COLUMNS = new Map([
  ["checks", new Set(["id", "payload", "created_at", "expires_at"])],
  ["schema_migrations", new Set(["version", "applied_at"])],
]);
const RATE_LIMIT_COLUMNS = new Map([
  ["rate_limit_config", new Set(["id", "salt"])],
  [
    "rate_limit_buckets",
    new Set(["client_hash", "window_start", "request_count"]),
  ],
]);
const BACKUP_NAME_RE = /^offersignal-(\d{8}T\d{6}Z)\.sqlite$/;

export class DatabaseAdminError extends Error {}

type Verification = { checks: number };

export function verifyDatabase(databasePath: string): Verification {
  const absolutePath = resolve(databasePath);
  if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) {
    throw new DatabaseAdminError(`Database does not exist: ${absolutePath}`);
  }

  let database: any;
  try {
    database = new DatabaseSync(absolutePath, { readOnly: true });
    const integrity = database.prepare("PRAGMA quick_check").get();
    if (!integrity || Object.values(integrity)[0] !== "ok") {
      throw new DatabaseAdminError("SQLite integrity check failed");
    }

    const tables = new Set(
      database
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((row: any) => row.name),
    );
    for (const [table, requiredColumns] of REQUIRED_COLUMNS) {
      if (!tables.has(table)) {
        throw new DatabaseAdminError(`Missing required table: ${table}`);
      }
      const columns = new Set(
        database.prepare(`PRAGMA table_info(${table})`).all()
          .map((row: any) => row.name),
      );
      const missing = [...requiredColumns]
        .filter((column) => !columns.has(column));
      if (missing.length) {
        throw new DatabaseAdminError(
          `Table ${table} is missing required columns: ${missing.join(", ")}`,
        );
      }
    }

    const migrationOne = database
      .prepare("SELECT 1 FROM schema_migrations WHERE version=1")
      .get();
    if (!migrationOne) {
      throw new DatabaseAdminError("Required schema migration 1 is missing");
    }

    const migrationTwo = database
      .prepare("SELECT 1 FROM schema_migrations WHERE version=2")
      .get();
    if (migrationTwo) {
      for (const [table, requiredColumns] of RATE_LIMIT_COLUMNS) {
        if (!tables.has(table)) {
          throw new DatabaseAdminError(`Missing required table: ${table}`);
        }
        const columns = new Set(
          database.prepare(`PRAGMA table_info(${table})`).all()
            .map((row: any) => row.name),
        );
        const missing = [...requiredColumns]
          .filter((column) => !columns.has(column));
        if (missing.length) {
          throw new DatabaseAdminError(
            `Table ${table} is missing required columns: ${missing.join(", ")}`,
          );
        }
      }
      const salt = database.prepare(
        "SELECT salt FROM rate_limit_config WHERE id=1",
      ).get()?.salt;
      if (!(salt instanceof Uint8Array) || salt.length !== 32) {
        throw new DatabaseAdminError("Rate-limit configuration is invalid");
      }
    }

    // Older backups gain retry support at startup. For v3 require the
    // live conflict target without performing any writes.
    if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=3").get()) {
      database.prepare(
        "EXPLAIN INSERT INTO checks(retry_hash) VALUES(NULL) ON CONFLICT(retry_hash) DO NOTHING",
      ).all();
      if (database.prepare(
        "SELECT 1 FROM checks WHERE retry_hash IS NOT NULL AND "
        + "(typeof(retry_hash) != 'blob' OR length(retry_hash) != 32) LIMIT 1",
      ).get()) {
        throw new DatabaseAdminError("Invalid check retry digest");
      }
    }

    let checkCount = 0;
    for (const row of database.prepare("SELECT payload FROM checks").iterate()) {
      checkCount += 1;
      try {
        const payload = JSON.parse(row.payload);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("payload is not an object");
        }
      } catch (error) {
        throw new DatabaseAdminError(
          "Stored result payload is not a valid JSON object",
          { cause: error },
        );
      }
    }
    return { checks: checkCount };
  } catch (error) {
    if (error instanceof DatabaseAdminError) throw error;
    throw new DatabaseAdminError(
      `Could not verify SQLite database: ${String(error)}`,
      { cause: error },
    );
  } finally {
    database?.close();
  }
}

function syncPath(path: string) {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }

  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function temporaryPath(destination: string) {
  return resolve(
    dirname(destination),
    `.${basename(destination)}.${randomUUID()}.tmp`,
  );
}

async function copyDatabase(source: string, destination: string) {
  const temporary = temporaryPath(destination);
  let sourceDatabase: any;
  try {
    sourceDatabase = new DatabaseSync(source, { readOnly: true });
    await backup(sourceDatabase, temporary);
    sourceDatabase.close();
    sourceDatabase = undefined;
    const sanitizedDatabase = new DatabaseSync(temporary);
    try {
      // Quota buckets are operational ephemera and may represent pseudonymous
      // client activity; never extend their lifetime in a backup or restore.
      const hasRateBuckets = sanitizedDatabase.prepare(
        "SELECT 1 FROM sqlite_schema "
        + "WHERE type='table' AND name='rate_limit_buckets'",
      ).get();
      if (hasRateBuckets) {
        sanitizedDatabase.exec("DELETE FROM rate_limit_buckets");
      }
    } finally {
      sanitizedDatabase.close();
    }
    chmodSync(temporary, 0o600);
    verifyDatabase(temporary);
    renameSync(temporary, destination);
    syncPath(destination);
  } catch (error) {
    sourceDatabase?.close();
    rmSync(temporary, { force: true });
    throw error;
  }
}

export async function backupDatabase(
  sourcePath: string,
  destinationPath: string,
): Promise<Verification> {
  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  if (source === destination) {
    throw new DatabaseAdminError("Backup destination must differ from the source");
  }
  if (!existsSync(dirname(destination))) {
    throw new DatabaseAdminError(
      `Backup directory does not exist: ${dirname(destination)}`,
    );
  }
  if (existsSync(destination)) {
    throw new DatabaseAdminError(
      `Refusing to overwrite existing backup: ${destination}`,
    );
  }

  const details = verifyDatabase(source);
  try {
    await copyDatabase(source, destination);
  } catch (error) {
    if (error instanceof DatabaseAdminError) throw error;
    throw new DatabaseAdminError(
      `Could not create SQLite backup: ${String(error)}`,
      { cause: error },
    );
  }
  return details;
}

export async function restoreDatabase(
  backupPath: string,
  destinationPath: string,
  serviceStopped = false,
): Promise<{ details: Verification; safetyCopy: string }> {
  if (!serviceStopped) {
    throw new DatabaseAdminError(
      "Restore requires --confirm-service-stopped after stopping the API",
    );
  }

  const backupPathAbsolute = resolve(backupPath);
  const destination = resolve(destinationPath);
  if (backupPathAbsolute === destination) {
    throw new DatabaseAdminError("Restore source must differ from the destination");
  }
  if (!existsSync(destination) || !lstatSync(destination).isFile()) {
    throw new DatabaseAdminError(
      `Restore destination does not exist: ${destination}`,
    );
  }

  const sidecars = [`${destination}-wal`, `${destination}-shm`]
    .filter((path) => existsSync(path));
  if (sidecars.length) {
    throw new DatabaseAdminError(
      `Refusing restore while SQLite sidecars exist: ${sidecars.join(", ")}. `
      + "Stop the API and checkpoint/close the database first.",
    );
  }

  const details = verifyDatabase(backupPathAbsolute);
  const timestamp = new Date().toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z");
  const safetyCopy = `${destination}.before-restore-${timestamp}`;
  if (existsSync(safetyCopy)) {
    throw new DatabaseAdminError(`Safety copy already exists: ${safetyCopy}`);
  }

  await backupDatabase(destination, safetyCopy);
  try {
    await copyDatabase(backupPathAbsolute, destination);
  } catch (error) {
    renameSync(safetyCopy, destination);
    throw error;
  }
  return { details, safetyCopy };
}

type PruneOptions = {
  retentionDays: number;
  keep?: number;
  apply?: boolean;
  now?: Date;
};

function formatTimestamp(date: Date) {
  return date.toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z");
}

function parseBackupTimestamp(value: string) {
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
    + `T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`;
  const timestamp = new Date(iso);
  if (Number.isNaN(timestamp.getTime()) || formatTimestamp(timestamp) !== value) {
    throw new DatabaseAdminError(`Invalid managed backup timestamp: ${value}`);
  }
  return timestamp.getTime();
}

export function pruneBackups(
  directoryPath: string,
  options: PruneOptions,
) {
  const { retentionDays, keep = 3, apply = false } = options;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new DatabaseAdminError("Retention days must be between 1 and 3650");
  }
  if (!Number.isInteger(keep) || keep < 1 || keep > 100) {
    throw new DatabaseAdminError("Keep count must be between 1 and 100");
  }
  if (existsSync(directoryPath) && lstatSync(directoryPath).isSymbolicLink()) {
    throw new DatabaseAdminError("Backup directory must not be a symlink");
  }

  const directory = resolve(directoryPath);
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
    throw new DatabaseAdminError(`Backup directory does not exist: ${directory}`);
  }
  const now = options.now || new Date();
  if (Number.isNaN(now.getTime())) {
    throw new DatabaseAdminError("Current time is invalid");
  }

  const backups = readdirSync(directory).flatMap((name) => {
    const match = BACKUP_NAME_RE.exec(name);
    if (!match) return [];
    const path = resolve(directory, name);
    const stats = lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new DatabaseAdminError(
        `Managed backup path is not a regular file: ${name}`,
      );
    }
    const timestampMs = parseBackupTimestamp(match[1]);
    if (timestampMs > now.getTime() + 5 * 60 * 1000) {
      throw new DatabaseAdminError(
        `Managed backup has a future timestamp: ${name}`,
      );
    }
    return [{ name, path, timestampMs, dev: stats.dev, ino: stats.ino }];
  });
  backups.sort((left, right) => right.timestampMs - left.timestampMs);

  // Never remove an older recovery point until the protected recent set is
  // known to contain structurally valid, readable backups.
  for (const backupFile of backups.slice(0, keep)) {
    verifyDatabase(backupFile.path);
  }

  const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const candidates = backups.slice(keep)
    .filter((backupFile) => backupFile.timestampMs < cutoffMs);
  if (apply && candidates.length) {
    for (const backupFile of candidates) {
      const currentStats = lstatSync(backupFile.path);
      if (
        currentStats.isSymbolicLink()
        || currentStats.dev !== backupFile.dev
        || currentStats.ino !== backupFile.ino
      ) {
        throw new DatabaseAdminError(
          `Managed backup changed during pruning: ${backupFile.name}`,
        );
      }
      unlinkSync(backupFile.path);
    }
    const directoryHandle = openSync(directory, "r");
    try {
      fsyncSync(directoryHandle);
    } finally {
      closeSync(directoryHandle);
    }
  }

  return {
    candidates: candidates.map((backupFile) => backupFile.name),
    retained: backups
      .filter((backupFile) => existsSync(backupFile.path))
      .map((backupFile) => backupFile.name),
  };
}

function defaultDatabase() {
  return process.env.OFFERSIGNAL_DB_PATH || "offersignal.sqlite";
}

function usage() {
  return [
    "Usage:",
    "  npm --prefix backend run db:verify -- [database]",
    "  npm --prefix backend run db:backup -- <destination> [database]",
    "  npm --prefix backend run db:restore -- <backup> [database] --confirm-service-stopped",
    "  npm --prefix backend run db:prune -- <directory> --retention-days <days> [--keep <count>] [--apply]",
  ].join("\n");
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (
    !command
    || command === "--help"
    || command === "-h"
    || args.includes("--help")
    || args.includes("-h")
  ) {
    console.log(usage());
    return;
  }

  if (command === "verify") {
    const database = args[0] || defaultDatabase();
    const details = verifyDatabase(database);
    console.log(`Verified ${database}: ${details.checks} saved result(s)`);
    return;
  }
  if (command === "backup") {
    if (!args[0]) throw new DatabaseAdminError(`Destination required\n${usage()}`);
    const destination = args[0];
    const database = args[1] || defaultDatabase();
    const details = await backupDatabase(database, destination);
    console.log(`Backed up ${details.checks} saved result(s) to ${destination}`);
    return;
  }
  if (command === "restore") {
    const confirmed = args.includes("--confirm-service-stopped");
    const positional = args.filter(
      (value) => value !== "--confirm-service-stopped",
    );
    if (!positional[0]) throw new DatabaseAdminError(`Backup required\n${usage()}`);
    const database = positional[1] || defaultDatabase();
    const result = await restoreDatabase(positional[0], database, confirmed);
    console.log(
      `Restored ${result.details.checks} saved result(s) to ${database}; `
      + `previous database saved at ${result.safetyCopy}`,
    );
    return;
  }
  if (command === "prune") {
    if (!args[0]) throw new DatabaseAdminError(`Directory required\n${usage()}`);
    const retentionIndex = args.indexOf("--retention-days");
    const keepIndex = args.indexOf("--keep");
    const retentionDays = Number(args[retentionIndex + 1]);
    const keep = keepIndex === -1 ? 3 : Number(args[keepIndex + 1]);
    if (retentionIndex === -1) {
      throw new DatabaseAdminError(`--retention-days is required\n${usage()}`);
    }
    const result = pruneBackups(args[0], {
      retentionDays,
      keep,
      apply: args.includes("--apply"),
    });
    const mode = args.includes("--apply") ? "Deleted" : "Would delete";
    console.log(`${mode}: ${result.candidates.join(", ") || "none"}`);
    console.log(`Retained ${result.retained.length} managed backup(s)`);
    return;
  }
  throw new DatabaseAdminError(`Unknown command: ${command}\n${usage()}`);
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : "";
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Database operation failed: ${message}`);
    process.exitCode = 1;
  });
}
