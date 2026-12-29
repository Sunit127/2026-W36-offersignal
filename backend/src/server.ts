import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";

const DB_PATH = process.env.OFFERSIGNAL_DB_PATH || "offersignal.sqlite";
const IS_TEST = process.env.NODE_ENV === "test";
const MAX_BODY = 64 * 1024; // Maximum accepted payload size in bytes.
// Bound slow clients so an idle or partial request cannot hold a connection indefinitely.
const REQUEST_TIMEOUT_MS = 15_000;
const HEADERS_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const SQLITE_STARTUP_RETRIES = 50;
const SQLITE_STARTUP_RETRY_MS = 100;
const startupWait = new Int32Array(new SharedArrayBuffer(4));

export function enableWriteAheadLogging(
  db: any,
  retries = SQLITE_STARTUP_RETRIES,
  retryMs = SQLITE_STARTUP_RETRY_MS,
) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      return;
    } catch (error: any) {
      const locked = error?.errcode === 5 || /database is locked/i.test(
        String(error?.message || error),
      );
      if (!locked || attempt === retries) throw error;
      // DatabaseSync is synchronous; Atomics.wait provides a bounded sleep
      // without burning CPU while another worker finishes first-time WAL setup.
      Atomics.wait(startupWait, 0, 0, retryMs);
    }
  }
}

function configuredRateLimit() {
  // Invalid configuration must fall back to a bounded quota, never NaN.
  const configured = Number.parseInt(
    process.env.OFFERSIGNAL_RATE_LIMIT || "60",
    10,
  );
  const value = Number.isFinite(configured) ? configured : 60;
  return Math.max(1, Math.min(value, 1_000));
}

const RATE_LIMIT = configuredRateLimit();
const WINDOW_MS = 60_000;
export const MAX_RATE_LIMIT_BUCKETS = 10_000;
const MAX_FORWARDED_HOPS = 20;
const MAX_FORWARDED_LENGTH = 2_048;
export function configuredAllowedOrigin(
  rawValue = process.env.OFFERSIGNAL_CORS_ORIGIN || "http://localhost:8080",
) {
  const origin = rawValue.trim();
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`Invalid OFFERSIGNAL_CORS_ORIGIN: ${origin}`);
  }
  if (
    origin === "*"
    || origin === "null"
    || !["http:", "https:"].includes(parsed.protocol)
    || parsed.username
    || parsed.password
    || parsed.origin !== origin
  ) {
    throw new Error(`Invalid OFFERSIGNAL_CORS_ORIGIN: ${origin}`);
  }
  return origin;
}

const ALLOWED_ORIGIN = configuredAllowedOrigin();
const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  "X-Permitted-Cross-Domain-Policies": "none",
  "Vary": "Origin",
};

type AddressFamily = "ipv4" | "ipv6";

function normalizeIp(value: string) {
  let address = value.trim();
  if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(address)) {
    address = address.slice(7);
  }
  const version = isIP(address);
  if (!version) return null;
  return {
    address,
    family: (version === 4 ? "ipv4" : "ipv6") as AddressFamily,
  };
}

export function configuredTrustedProxies(
  rawValue = process.env.OFFERSIGNAL_TRUSTED_PROXIES || "",
) {
  const blockList = new BlockList();
  let count = 0;
  for (const rawEntry of rawValue.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const parts = entry.split("/");
    if (parts.length > 2) {
      throw new Error(`Invalid OFFERSIGNAL_TRUSTED_PROXIES entry: ${entry}`);
    }
    const normalized = normalizeIp(parts[0]);
    if (!normalized) {
      throw new Error(`Invalid OFFERSIGNAL_TRUSTED_PROXIES entry: ${entry}`);
    }

    if (parts.length === 1) {
      blockList.addAddress(normalized.address, normalized.family);
    } else {
      const prefix = Number(parts[1]);
      const maximum = normalized.family === "ipv4" ? 32 : 128;
      if (!/^\d+$/.test(parts[1]) || prefix < 0 || prefix > maximum) {
        throw new Error(`Invalid OFFERSIGNAL_TRUSTED_PROXIES entry: ${entry}`);
      }
      blockList.addSubnet(normalized.address, prefix, normalized.family);
    }
    count += 1;
  }
  return { blockList, count };
}

const TRUSTED_PROXIES = configuredTrustedProxies();

function isTrustedProxy(
  value: ReturnType<typeof normalizeIp>,
  trustedProxies: ReturnType<typeof configuredTrustedProxies>,
) {
  return Boolean(
    value
    && trustedProxies.count
    && trustedProxies.blockList.check(value.address, value.family),
  );
}

export function resolveClientAddress(
  peer: string | undefined,
  forwardedFor: string | undefined,
  trustedProxies = TRUSTED_PROXIES,
) {
  const peerAddress = peer ? normalizeIp(peer) : null;
  if (!peerAddress) return peer || "unknown";
  if (!forwardedFor || !isTrustedProxy(peerAddress, trustedProxies)) {
    return peerAddress.address;
  }

  const rawChain = forwardedFor.split(",");
  if (
    forwardedFor.length > MAX_FORWARDED_LENGTH
    || rawChain.length > MAX_FORWARDED_HOPS
  ) {
    return peerAddress.address;
  }
  const chain = rawChain.map(normalizeIp);
  if (chain.some((address) => !address)) return peerAddress.address;

  let current = peerAddress;
  for (const candidate of chain.reverse()) {
    if (!isTrustedProxy(current, trustedProxies)) break;
    current = candidate!;
  }
  return current.address;
}

class ValidationError extends Error {}

function isBoundedText(value: unknown, maxLength: number) {
  return (
    typeof value === "string"
    && value.trim().length > 0
    && value.length <= maxLength
  );
}

function configuredRetentionSeconds() {
  const configured = Number.parseInt(
    process.env.OFFERSIGNAL_RETENTION_SECONDS || String(30 * 24 * 60 * 60),
    10,
  );
  const value = Number.isFinite(configured) ? configured : 30 * 24 * 60 * 60;
  return Math.max(300, Math.min(value, 365 * 24 * 60 * 60));
}

const RETENTION_SECONDS = configuredRetentionSeconds();

function configuredCleanupIntervalMs() {
  const configured = Number.parseInt(
    process.env.OFFERSIGNAL_CLEANUP_INTERVAL_SECONDS || "3600",
    10,
  );
  const seconds = Number.isFinite(configured) ? configured : 3600;
  return Math.max(60, Math.min(seconds, 24 * 60 * 60)) * 1000;
}

const CLEANUP_INTERVAL_MS = configuredCleanupIntervalMs();

function expiryFor(createdAt: string) {
  const created = Date.parse(createdAt);
  const base = Number.isFinite(created) ? created : Date.now();
  return new Date(base + RETENTION_SECONDS * 1000).toISOString();
}

function purgeExpired(db: any) {
  db.prepare("DELETE FROM checks WHERE expires_at IS NOT NULL AND expires_at <= ?")
    .run(new Date().toISOString());
}

export function migrate(db: any) {
  // Apply the contention wait before WAL setup so simultaneous worker starts
  // do not fail while another process is creating or upgrading the database.
  db.exec("PRAGMA busy_timeout=5000");
  enableWriteAheadLogging(db);
  // Serialize schema inspection and upgrades across simultaneous workers.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations " +
        "(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    if (!db.prepare("SELECT version FROM schema_migrations WHERE version=1").get()) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS checks (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        )
      `);
      db.prepare(
        "INSERT INTO schema_migrations(version, applied_at) VALUES(1, ?)",
      ).run(new Date().toISOString());
    }

    const columns = db.prepare("PRAGMA table_info(checks)").all();
    if (!columns.some((column: any) => column.name === "expires_at")) {
      db.exec("ALTER TABLE checks ADD COLUMN expires_at TEXT");
    }

    // Rebuild on upgrade or restore before backfill and request-time cleanup.
    db.exec("CREATE INDEX IF NOT EXISTS checks_expiry_idx ON checks(expires_at)");
    const legacyRows = db.prepare(
      "SELECT id,created_at FROM checks WHERE expires_at IS NULL",
    ).all();
    for (const row of legacyRows) {
      db.prepare("UPDATE checks SET expires_at=? WHERE id=?")
        .run(expiryFor(row.created_at), row.id);
    }

    if (!db.prepare("SELECT version FROM schema_migrations WHERE version=2").get()) {
      // Share short-lived quota state across API workers without retaining
      // plaintext client addresses.
      db.exec(`
        CREATE TABLE IF NOT EXISTS rate_limit_config (
          id INTEGER PRIMARY KEY CHECK(id=1),
          salt BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rate_limit_buckets (
          client_hash BLOB PRIMARY KEY,
          window_start INTEGER NOT NULL,
          request_count INTEGER NOT NULL CHECK(request_count > 0)
        );
        CREATE INDEX IF NOT EXISTS rate_limit_window_idx
          ON rate_limit_buckets(window_start);
      `);
      db.prepare(
        "INSERT OR IGNORE INTO rate_limit_config(id,salt) VALUES(1,?)",
      ).run(randomBytes(32));
      db.prepare(
        "INSERT INTO schema_migrations(version, applied_at) VALUES(2, ?)",
      ).run(new Date().toISOString());
    }
    if (!columns.some((column: { name: string }) => column.name === "retry_hash")) {
      db.exec("ALTER TABLE checks ADD COLUMN retry_hash BLOB");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS checks_retry_idx ON checks(retry_hash)");
    db.prepare(
      "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(3, ?)",
    ).run(new Date().toISOString());
    purgeExpired(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function rateLimitSalt(db: any): Uint8Array {
  const salt = db.prepare(
    "SELECT salt FROM rate_limit_config WHERE id=1",
  ).get()?.salt;
  if (!(salt instanceof Uint8Array) || salt.length !== 32) {
    throw new Error("Rate-limit configuration is unavailable");
  }
  return salt;
}

export function checkRateLimit(
  db: any,
  clientKey: string,
  now = Date.now(),
  limit = RATE_LIMIT,
  maxBuckets = MAX_RATE_LIMIT_BUCKETS,
) {
  const windowStart = now - (now % WINDOW_MS);
  const retryAfter = Math.max(1, Math.ceil((windowStart + WINDOW_MS - now) / 1000));
  const clientHash = createHmac("sha256", Buffer.from(rateLimitSalt(db)))
    .update(clientKey)
    .digest();

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM rate_limit_buckets WHERE window_start < ?")
      .run(windowStart);
    const row = db.prepare(
      "SELECT window_start,request_count FROM rate_limit_buckets "
      + "WHERE client_hash=?",
    ).get(clientHash);
    let requestCount: number;
    if (!row) {
      const bucketCount = db.prepare(
        "SELECT COUNT(*) AS count FROM rate_limit_buckets",
      ).get().count;
      if (bucketCount >= maxBuckets) {
        db.exec("ROLLBACK");
        return { limited: true, retryAfter };
      }
      requestCount = 1;
      db.prepare(
        "INSERT INTO rate_limit_buckets"
        + "(client_hash,window_start,request_count) VALUES(?,?,?)",
      ).run(clientHash, windowStart, requestCount);
    } else if (row.window_start !== windowStart) {
      requestCount = 1;
      db.prepare(
        "UPDATE rate_limit_buckets SET window_start=?,request_count=1 "
        + "WHERE client_hash=?",
      ).run(windowStart, clientHash);
    } else {
      requestCount = Math.min(row.request_count + 1, limit + 1);
      db.prepare(
        "UPDATE rate_limit_buckets SET request_count=? WHERE client_hash=?",
      ).run(requestCount, clientHash);
    }
    db.exec("COMMIT");
    return { limited: requestCount > limit, retryAfter };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(path = DB_PATH) {
  // In test mode, the caller may pass :memory: to avoid persistent artifacts.
  const db = new DatabaseSync(path);
  migrate(db);
  return db;
}

export function checkDatabaseReadiness(db: any) {
  const result = db.prepare("PRAGMA quick_check(1)").get();
  if (!result || Object.values(result)[0] !== "ok") {
    throw new Error("SQLite quick_check failed");
  }

  // A synchronous lock wait also stalls liveness and unrelated requests.
  const previousTimeout = db.prepare("PRAGMA busy_timeout").get().timeout;
  db.exec("PRAGMA busy_timeout=100");
  try {
    db.exec("BEGIN IMMEDIATE");
  } finally {
    db.exec(`PRAGMA busy_timeout=${previousTimeout}`);
  }

  try {
    rateLimitSalt(db);
    const versions = db.prepare(
      "SELECT COUNT(*) AS count FROM schema_migrations WHERE version IN (1, 2, 3)",
    ).get().count;
    if (versions !== 3) {
      throw new Error("Schema migration ledger is unavailable");
    }

    // A valid SQLite file can still lack a table or reject application writes.
    const now = new Date().toISOString();
    const check = db.prepare(
      "INSERT INTO checks(id,payload,created_at,expires_at,retry_hash) "
      + "VALUES(?,?,?,?,?) ON CONFLICT(retry_hash) DO NOTHING",
    ).run(randomUUID(), "{}", now, expiryFor(now), randomBytes(32));
    const bucket = db.prepare(
      "INSERT INTO rate_limit_buckets(client_hash,window_start,request_count) "
      + "VALUES(?,?,1)",
    ).run(randomBytes(32), 0);
    if (check.changes !== 1 || bucket.changes !== 1) {
      throw new Error("Database rejected probe writes");
    }
  } finally {
    db.exec("ROLLBACK");
  }
}

function sendJsonResponse(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Idempotency-Key",
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
}

async function readRequestBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      throw new Error("body-too-large");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("invalid-json");
  }
}

function validateInput(input: any) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("JSON object required");
  }

  if ("message" in input || "messageText" in input || "rawMessage" in input) {
    throw new ValidationError("Raw message text is never accepted by this service");
  }

  // Reject unknown keys so future client changes cannot silently broaden the
  // privacy contract or persist data that was not explicitly reviewed.
  const allowedKeys = new Set(["label", "channel", "score", "level", "matches", "actions"]);
  const hasUnknownKey = Object.keys(input).some((key) => !allowedKeys.has(key));
  if (hasUnknownKey) {
    throw new ValidationError("unknown field");
  }

  if (typeof input.label !== "string" || input.label.trim().length < 1 || input.label.trim().length > 70) {
    throw new ValidationError("label must be 1-70 characters");
  }

  if (
    !["email", "text", "whatsapp", "social", "jobboard", "other"].includes(
      input.channel,
    )
  ) {
    throw new ValidationError("invalid channel");
  }

  if (!Number.isInteger(input.score) || input.score < 0 || input.score > 100) {
    throw new ValidationError("score must be an integer from 0 to 100");
  }

  if (!["low", "verify", "high"].includes(input.level)) {
    throw new ValidationError("invalid level");
  }

  const expectedLevel = input.score >= 50
    ? "high"
    : input.score >= 20
      ? "verify"
      : "low";
  if (input.level !== expectedLevel) {
    throw new ValidationError("level does not match score");
  }

  const allowedMatchKeys = new Set(["id", "title", "why"]);
  if (
    !Array.isArray(input.matches)
    || input.matches.length > 20
    || !input.matches.every((entry: any) => {
      return (
        entry &&
        Object.keys(entry).every((key) => allowedMatchKeys.has(key)) &&
        isBoundedText(entry.id, 40) &&
        isBoundedText(entry.title, 160) &&
        isBoundedText(entry.why, 400)
      );
    })
  ) {
    throw new ValidationError("invalid matches");
  }

  const matchIds = new Set(input.matches.map((entry: any) => entry.id.trim()));
  if (matchIds.size !== input.matches.length) {
    throw new ValidationError("duplicate match ids");
  }

  if (
    !Array.isArray(input.actions)
    || input.actions.length < 1
    || input.actions.length > 20
    || !input.actions.every((value: any) => {
      return isBoundedText(value, 400);
    })
  ) {
    throw new ValidationError("invalid actions");
  }

  return {
    label: input.label.trim(),
    channel: input.channel,
    score: input.score,
    level: input.level,
    matches: input.matches.map((entry: any) => ({
      id: entry.id.trim(),
      title: entry.title.trim(),
      why: entry.why.trim(),
    })),
    actions: input.actions.map((value: any) => value.trim()),
  };
}

function saveCheck(db: DatabaseSync, summary: ReturnType<typeof validateInput>, key?: string) {
  const digest = key ? createHash("sha256").update(key).digest() : null;
  // Hold the writer lock across cleanup and replay, even with multiple workers.
  db.exec("BEGIN IMMEDIATE");
  try {
    purgeExpired(db);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const expiresAt = expiryFor(createdAt);
    const check = { ...summary, createdAt };
    const inserted = db.prepare(
      "INSERT INTO checks(id,payload,created_at,expires_at,retry_hash) "
      + "VALUES(?,?,?,?,?) ON CONFLICT(retry_hash) DO NOTHING",
    ).run(id, JSON.stringify(check), createdAt, expiresAt, digest);

    if (inserted.changes === 1) {
      db.exec("COMMIT");
      return { id, createdAt, expiresAt, check };
    }

    const previous = db.prepare(
      "SELECT id,payload,created_at,expires_at FROM checks WHERE retry_hash=?",
    ).get(digest);
    // The server timestamp belongs to the first save, not the retry.
    const originalCheck = { ...summary, createdAt: previous?.created_at };
    if (!previous || previous.payload !== JSON.stringify(originalCheck)) {
      db.exec("ROLLBACK");
      return null;
    }
    db.exec("COMMIT");
    return {
      id: previous.id,
      createdAt: previous.created_at,
      expiresAt: previous.expires_at,
      check: originalCheck,
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function createServerForDb(
  db: any,
  cleanupIntervalMs = CLEANUP_INTERVAL_MS,
  trustedProxies = TRUSTED_PROXIES,
) {
  migrate(db);

  const server = createServer((req, res) => {
    handleRequest(req, res, db, trustedProxies).catch(() => {
      // Never expose storage errors or stack traces to clients.
      if (!res.headersSent) {
        sendJsonResponse(res, 503, { error: "service_unavailable" });
      } else {
        res.destroy();
      }
    });
  });
  // Explicitly bound request, header, and idle connection lifetimes instead of
  // inheriting environment-specific Node defaults.
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  server.on("listening", () => {
    cleanupTimer = setInterval(() => {
      try {
        purgeExpired(db);
      } catch {
        // Keep serving and retry later without exposing storage details.
        console.error("OfferSignal retention cleanup failed");
      }
    }, cleanupIntervalMs);
    cleanupTimer.unref();
  });
  server.on("close", () => {
    if (cleanupTimer) clearInterval(cleanupTimer);
  });

  return server;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  db: any,
  trustedProxies: ReturnType<typeof configuredTrustedProxies>,
) {
    const contentLength = req.headers["content-length"];
    if (contentLength !== undefined) {
      if (!/^\d+$/.test(contentLength)) {
        return sendJsonResponse(res, 400, { error: "invalid_content_length" });
      }
      if (Number(contentLength) > MAX_BODY) {
        return sendJsonResponse(res, 413, { error: "body_too_large" });
      }
    }

    const forwardedFor = req.headers["x-forwarded-for"];
    const ip = resolveClientAddress(
      req.socket.remoteAddress,
      typeof forwardedFor === "string" ? forwardedFor : undefined,
      trustedProxies,
    );
    if (req.method === "OPTIONS") {
      // CORS preflight should always be answered quickly.
      res.writeHead(204, {
        ...SECURITY_HEADERS,
        "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Idempotency-Key",
      });
      return res.end();
    }

    // Keep CORS preflights and operational probes available under API load.
    const shouldLimit = (
      req.method !== "OPTIONS"
      && !["/healthz", "/readyz"].includes(req.url || "")
    );
    if (shouldLimit) {
      const rateLimit = checkRateLimit(db, ip);
      if (rateLimit.limited) {
        return sendJsonResponse(
          res,
          429,
          { error: "rate_limit_exceeded" },
          { "Retry-After": String(rateLimit.retryAfter) },
        );
      }
    }

    if (req.url === "/healthz" && req.method === "GET") {
      return sendJsonResponse(res, 200, { status: "ok" });
    }

    if (req.url === "/readyz" && req.method === "GET") {
      try {
        checkDatabaseReadiness(db);
      } catch {
        return sendJsonResponse(res, 503, { error: "database_not_ready" });
      }
      return sendJsonResponse(res, 200, { status: "ready" });
    }

    if (req.url === "/api/v1/checks" && req.method === "POST") {
      const contentType = req.headers["content-type"] || "";
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        return sendJsonResponse(res, 415, { error: "content_type_required" });
      }
      try {
        const key = req.headers["idempotency-key"];
        if (key !== undefined && (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key))) {
          return sendJsonResponse(res, 400, { error: "invalid_retry_key" });
        }
        const summary = validateInput(await readRequestBody(req));
        const saved = saveCheck(db, summary, key);
        if (!saved) {
          return sendJsonResponse(res, 409, { error: "retry_key_conflict" });
        }
        return sendJsonResponse(res, 201, saved);
      } catch (error: any) {
        if (error.message === "body-too-large") {
          return sendJsonResponse(res, 413, { error: "body_too_large" });
        }
        if (error.message === "invalid-json") {
          return sendJsonResponse(res, 400, { error: "invalid_json" });
        }
        if (error instanceof ValidationError) {
          return sendJsonResponse(res, 400, { error: error.message });
        }
        throw error;
      }
    }

    const checkIdMatch = req.url?.match(/^\/api\/v1\/checks\/([0-9a-f-]{36})$/);
    if (checkIdMatch && req.method === "GET") {
      purgeExpired(db);
      const row = db.prepare(
        "SELECT payload,created_at,expires_at FROM checks "
        + "WHERE id=? AND expires_at > ?",
      ).get(checkIdMatch[1], new Date().toISOString());
      if (!row) {
        return sendJsonResponse(res, 404, { error: "check_not_found" });
      }
      return sendJsonResponse(res, 200, {
        id: checkIdMatch[1],
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        check: JSON.parse(row.payload),
      });
    }

    if (checkIdMatch && req.method === "DELETE") {
      purgeExpired(db);
      const deleted = db.prepare("DELETE FROM checks WHERE id=?").run(checkIdMatch[1]);
      if (!deleted.changes) {
        return sendJsonResponse(res, 404, { error: "check_not_found" });
      }
      return sendJsonResponse(res, 204, null);
    }

    return sendJsonResponse(res, 404, { error: "not_found" });
}

export const app = createServerForDb(openDatabase(IS_TEST ? ":memory:" : DB_PATH));

if (!IS_TEST) {
  const port = Number(process.env.PORT || 8787);
  app.listen(port, "127.0.0.1", () => {
    console.log(`OfferSignal API listening on http://127.0.0.1:${port}`);
  });
}
