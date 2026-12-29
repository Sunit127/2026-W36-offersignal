import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Node 22.5+ is required for node:sqlite.
// @ts-ignore
import { DatabaseSync } from "node:sqlite";
import {
  checkDatabaseReadiness,
  checkRateLimit,
  configuredAllowedOrigin,
  configuredTrustedProxies,
  createServerForDb,
  enableWriteAheadLogging,
  migrate,
  resolveClientAddress,
} from "../src/server.ts";
import {
  createTeamCheck,
  deleteTeamCheck,
  getTeamCheck,
} from "../../team-api.js";

test("WAL setup retries only transient startup locks", () => {
  let attempts = 0;
  enableWriteAheadLogging(
    {
      exec() {
        attempts += 1;
        if (attempts < 3) {
          const error: any = new Error("database is locked");
          error.errcode = 5;
          throw error;
        }
      },
    },
    3,
    1,
  );
  assert.equal(attempts, 3);
  assert.throws(
    () => enableWriteAheadLogging({
      exec: () => {
        throw new Error("denied");
      },
    }),
    /denied/,
  );
});

test("health and privacy-preserving create/fetch", async (t) => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  assert.equal(db.prepare("PRAGMA busy_timeout").get()?.timeout, 5_000);

  const server = createServerForDb(db);
  assert.equal(server.requestTimeout, 15_000);
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      resolve();
    }),
  );

  // Always close server and DB in teardown so Node exits cleanly.
  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      }),
    );
    db.close();
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, "ok");

  const ready = await fetch(`${base}/readyz`);
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).status, "ready");

  // Liveness probes must remain available even when the API quota is exhausted.
  const probes = await Promise.all(
    Array.from({ length: 65 }, () => fetch(base + "/healthz")),
  );
  assert.ok(probes.every((response) => response.status === 200));
  const readinessProbes = await Promise.all(
    Array.from({ length: 65 }, () => fetch(base + "/readyz")),
  );
  assert.ok(readinessProbes.every((response) => response.status === 200));

  const preflight = await fetch(base + "/api/v1/checks", {
    method: "OPTIONS",
    headers: {
      origin: "http://localhost:8080",
      "access-control-request-method": "POST",
      "access-control-request-headers": "Content-Type, Idempotency-Key",
    },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") || "", /idempotency-key/i);
  assert.equal(preflight.headers.get("x-content-type-options"), "nosniff");
  assert.equal(preflight.headers.get("cache-control"), "no-store");
  assert.equal(preflight.headers.get("permissions-policy"), "camera=(), geolocation=(), microphone=()");
  assert.equal(preflight.headers.get("x-permitted-cross-domain-policies"), "none");

  const oversizedDeclared = await fetch(base + "/api/v1/checks", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": "65537",
    },
    body: "x".repeat(65537),
  });
  assert.equal(oversizedDeclared.status, 413);
  assert.deepEqual(await oversizedDeclared.json(), { error: "body_too_large" });

  const payload = {
    label: "Remote role",
    channel: "email",
    score: 12,
    level: "low",
    matches: [],
    actions: ["Verify the employer independently."],
  };

  const result = {
    ...payload,
    message: "This raw message must not be uploaded.",
    senderEmail: "private@example.com",
  };
  // Simulate losing the response after SQLite has committed the summary.
  let original: unknown;
  await assert.rejects(createTeamCheck(base, result, async (url, init) => {
    const response = await fetch(url, init);
    assert.equal(response.status, 201);
    original = await response.json();
    throw new Error("lost response");
  }), /lost response/);
  const saved = await createTeamCheck(base, result);
  assert.ok(original && typeof original === "object" && "id" in original && "expiresAt" in original);
  assert.deepEqual(saved, { id: original.id, expiresAt: original.expiresAt });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM checks").get()?.n, 1);

  const fetched = await getTeamCheck(base, saved.id);
  assert.equal(fetched.check.label, "Remote role");
  assert.equal(fetched.check.score, 12);
  assert.equal("message" in fetched.check, false);
  assert.equal("senderEmail" in fetched.check, false);

  assert.equal(await deleteTeamCheck(base, saved.id), 204);
  assert.equal(await getTeamCheck(base, saved.id), null);
  assert.equal(await deleteTeamCheck(base, saved.id), 404);

  const unsupported = await fetch(base + "/api/v1/checks", { method: "POST", body: JSON.stringify(payload) });
  assert.equal(unsupported.status, 415);
  assert.equal(unsupported.headers.get("x-frame-options"), "DENY");

  // Raw message text must be rejected to keep saved content private.
  const raw = await fetch(`${base}/api/v1/checks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, message: "never" }),
  });
  assert.equal(raw.status, 400);

  // Unknown fields must fail closed so the privacy contract cannot broaden silently.
  const unknown = await fetch(`${base}/api/v1/checks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, senderEmail: "recruiter@example.com" }),
  });
  assert.equal(unknown.status, 400);

  // Nested summaries must fail closed instead of being silently truncated.
  const match = { id: "pay", title: "Payment", why: "Verify fees" };
  for (const extra of [{ "": "private" }, { matches: [{ ...match, message: "private" }] }]) {
    const rejected = await fetch(`${base}/api/v1/checks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, ...extra }),
    });
    assert.equal(rejected.status, 400);
    assert.doesNotMatch(await rejected.text(), /private/);
  }

  const oversizedMatch = await fetch(`${base}/api/v1/checks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...payload,
      matches: [{ id: "rule", title: "x".repeat(161), why: "Reason" }],
    }),
  });
  assert.equal(oversizedMatch.status, 400);

  const blankAction = await fetch(`${base}/api/v1/checks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, actions: ["   "] }),
  });
  assert.equal(blankAction.status, 400);

  const emptyActions = await fetch(`${base}/api/v1/checks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, actions: [] }),
  });
  assert.equal(emptyActions.status, 400);
  assert.deepEqual(await emptyActions.json(), { error: "invalid actions" });

  const inconsistentLevel = await fetch(`${base}/api/v1/checks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, score: 55, level: "low" }),
  });
  assert.equal(inconsistentLevel.status, 400);
  assert.deepEqual(await inconsistentLevel.json(), {
    error: "level does not match score",
  });

  for (const repeatedId of ["urgency", " urgency "]) {
    const duplicateMatches = await fetch(`${base}/api/v1/checks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...payload,
        matches: [
          { id: "urgency", title: "Urgency", why: "Pressure to act." },
          { id: repeatedId, title: "Urgency again", why: "Repeated signal." },
        ],
      }),
    });
    assert.equal(duplicateMatches.status, 400);
    assert.deepEqual(await duplicateMatches.json(), { error: "duplicate match ids" });
  }

  const expiredId = "00000000-0000-4000-8000-000000000001";
  db.prepare(
    "INSERT INTO checks(id,payload,created_at,expires_at) VALUES(?,?,?,?)",
  ).run(
    expiredId,
    JSON.stringify(payload),
    "2020-01-01T00:00:00.000Z",
    "2020-01-02T00:00:00.000Z",
  );
  const expired = await fetch(`${base}/api/v1/checks/${expiredId}`);
  assert.equal(expired.status, 404);
});


test("concurrent retries are bound to one live summary", async (t) => {
  const db = new DatabaseSync(":memory:");
  const server = createServerForDb(db);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/api/v1/checks`;
  const key = "ab".repeat(32);
  function post(label = "Test role", retryKey = key) {
    return fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": retryKey },
      body: JSON.stringify({
        label, channel: "email", score: 12, level: "low", matches: [], actions: ["Verify."],
      }),
    });
  }

  const responses = await Promise.all(Array.from({ length: 4 }, () => post()));
  const original = await responses[0].json() as { id: string };
  assert.equal(responses[0].status, 201);
  for (const response of responses.slice(1)) {
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), original);
  }
  assert.deepEqual(
    db.prepare("SELECT length(retry_hash) AS n FROM checks").all().map(row => row.n), [32],
  );
  const changed = await post("Other role");
  assert.equal(changed.status, 409);
  assert.equal((await changed.text()).includes(original.id), false);
  assert.equal((await post("Test role", "short")).status, 400);
  assert.equal((await fetch(endpoint + "/" + original.id, { method: "DELETE" })).status, 204);
  const fresh = await (await post()).json() as { id: string };
  assert.notEqual(fresh.id, original.id);
  db.exec("UPDATE checks SET expires_at='2000-01-01'");
  const replacement = await (await post()).json() as { id: string };
  assert.notEqual(replacement.id, fresh.id);
});

test("readiness reports database failures while liveness remains available", async (t) => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const server = createServerForDb(db);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  db.close();
  const health = await fetch("http://127.0.0.1:" + address.port + "/healthz");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const ready = await fetch("http://127.0.0.1:" + address.port + "/readyz");
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { error: "database_not_ready" });
});


for (const damage of [
  "DROP TABLE checks",
  "DROP INDEX checks_retry_idx",
  "DROP TABLE rate_limit_buckets",
  "ALTER TABLE checks RENAME COLUMN payload TO obsolete",
  "DELETE FROM schema_migrations WHERE version=1",
  "CREATE TRIGGER skip_write BEFORE INSERT ON checks BEGIN SELECT RAISE(IGNORE); END",
    "UPDATE rate_limit_config SET salt=42",
]) {
  test(`readiness rejects incomplete storage: ${damage}`, async (t) => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const server = createServerForDb(db);
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    db.exec(damage);
    const response = await fetch(base + "/readyz");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "database_not_ready" });
    assert.equal((await fetch(base + "/healthz")).status, 200);
  });
}

test("readiness bounds writer wait and rolls back both probe inserts", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "offersignal-readiness-"));
  const path = join(directory, "busy.sqlite");
  const writer = new DatabaseSync(path);
  const probe = new DatabaseSync(path);
  t.after(() => {
    writer.close();
    probe.close();
    rmSync(directory, { recursive: true, force: true });
  });
  migrate(writer);
  migrate(probe);
  probe.exec("PRAGMA busy_timeout=4000");
  writer.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  assert.throws(() => checkDatabaseReadiness(probe), /locked/);
  assert.ok(performance.now() - started < 2000);
  writer.exec("ROLLBACK");

  checkDatabaseReadiness(probe);
  assert.equal(probe.prepare("PRAGMA busy_timeout").get()?.timeout, 4000);
  assert.equal(probe.prepare("SELECT count(*) AS n FROM checks").get()?.n, 0);
  assert.equal(probe.prepare("SELECT count(*) AS n FROM rate_limit_buckets").get()?.n, 0);
});

test("readiness requires a writable database", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  db.exec("PRAGMA query_only=ON");

  assert.throws(() => checkDatabaseReadiness(db));

  db.close();
});


test("migrate adopts a legacy checks table without a migration ledger", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE checks (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL)");
  const createdAt = new Date().toISOString();
  db.prepare("INSERT INTO checks(id,payload,created_at) VALUES(?,?,?)").run(
    "legacy-id",
    "{}",
    createdAt,
  );

  migrate(db);

  const columns = db.prepare("PRAGMA table_info(checks)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "expires_at"));
  assert.equal(
    db.prepare("SELECT version FROM schema_migrations WHERE version=1").get()?.version,
    1,
  );
  assert.ok(
    db.prepare("SELECT expires_at FROM checks WHERE id=?").get("legacy-id")?.expires_at,
  );
  db.close();
});


test("rate limit is shared and discards plaintext addresses", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "offersignal-rate-limit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "shared.sqlite");
  const firstWorker = new DatabaseSync(path);
  migrate(firstWorker);
  const secondWorker = new DatabaseSync(path);
  migrate(secondWorker);
  t.after(() => {
    firstWorker.close();
    secondWorker.close();
  });

  assert.deepEqual(
    checkRateLimit(firstWorker, "203.0.113.25", 1_800_000_000_000, 1),
    { limited: false, retryAfter: 60 },
  );
  assert.deepEqual(
    checkRateLimit(secondWorker, "203.0.113.25", 1_800_000_001_000, 1),
    { limited: true, retryAfter: 59 },
  );
  const stored = secondWorker.prepare(
    "SELECT client_hash FROM rate_limit_buckets",
  ).get() as { client_hash: Uint8Array } | undefined;
  assert.ok(stored);
  assert.equal(
    Buffer.from(stored.client_hash).includes(Buffer.from("203.0.113.25")),
    false,
  );
});


test("rate limit prunes old windows and bounds new clients", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);

  assert.equal(
    checkRateLimit(db, "203.0.113.1", 1_800_000_000_000, 60, 1).limited,
    false,
  );
  assert.equal(
    checkRateLimit(db, "203.0.113.2", 1_800_000_001_000, 60, 1).limited,
    true,
  );
  assert.equal(
    checkRateLimit(db, "203.0.113.2", 1_800_000_060_000, 60, 1).limited,
    false,
  );
  db.close();
});


test("forwarded client addresses require a trusted proxy", () => {
  const trusted = configuredTrustedProxies(
    "127.0.0.0/8, 2001:db8:ffff::/48",
  );

  assert.equal(
    resolveClientAddress("198.51.100.9", "203.0.113.4", trusted),
    "198.51.100.9",
  );
  assert.equal(
    resolveClientAddress("127.0.0.1", "203.0.113.4", trusted),
    "203.0.113.4",
  );
  assert.equal(
    resolveClientAddress(
      "127.0.0.1",
      "203.0.113.4, 2001:db8:ffff::10",
      trusted,
    ),
    "203.0.113.4",
  );
  assert.equal(
    resolveClientAddress("::ffff:127.0.0.1", "203.0.113.5", trusted),
    "203.0.113.5",
  );

  assert.equal(
    resolveClientAddress("127.0.0.1", "not-an-ip", trusted),
    "127.0.0.1",
  );
  assert.equal(
    resolveClientAddress(
      "127.0.0.1",
      Array.from({ length: 21 }, () => "203.0.113.4").join(","),
      trusted,
    ),
    "127.0.0.1",
  );
  assert.throws(
    () => configuredTrustedProxies("127.0.0.1, not-a-network"),
    /not-a-network/,
  );
});


test("CORS origin must be exact and non-permissive", () => {
  assert.equal(
    configuredAllowedOrigin(" https://team.example "),
    "https://team.example",
  );

  for (const origin of [
    "*",
    "null",
    "https://team.example/",
    "https://team.example/path",
    "https://user:secret@team.example",
    "file:///tmp/frontend",
    "https://team.example:99999",
  ]) {
    assert.throws(
      () => configuredAllowedOrigin(origin),
      /Invalid OFFERSIGNAL_CORS_ORIGIN/,
    );
  }
});


test("rate limit separates clients behind a trusted proxy", async (t) => {
  const db = new DatabaseSync(":memory:");
  const trusted = configuredTrustedProxies("127.0.0.0/8");
  const server = createServerForDb(db, 60_000, trusted);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/not-found`;
  const firstClient = await Promise.all(
    Array.from({ length: 60 }, () => {
      return fetch(url, { headers: { "x-forwarded-for": "203.0.113.10" } });
    }),
  );
  assert.ok(firstClient.every((response) => response.status === 404));

  const secondClient = await fetch(url, {
    headers: { "x-forwarded-for": "203.0.113.11" },
  });
  assert.equal(secondClient.status, 404);
  const repeatedFirstClient = await fetch(url, {
    headers: { "x-forwarded-for": "203.0.113.10" },
  });
  assert.equal(repeatedFirstClient.status, 429);
});


test("idle retention cleanup removes expired summaries", async (t) => {
  const db = new DatabaseSync(":memory:");
  const server = createServerForDb(db, 10);
  db.prepare(
    "INSERT INTO checks(id,payload,created_at,expires_at) VALUES(?,?,?,?)",
  ).run(
    "00000000-0000-4000-8000-000000000002",
    "{}",
    "2020-01-01T00:00:00.000Z",
    "2020-01-02T00:00:00.000Z",
  );

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const row = db.prepare("SELECT 1 FROM checks WHERE id=?").get(
      "00000000-0000-4000-8000-000000000002",
    );
    if (!row) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(
    db.prepare("SELECT 1 FROM checks WHERE id=?").get(
      "00000000-0000-4000-8000-000000000002",
    ),
    undefined,
  );
});

test("existing checks gain indexed expiry cleanup", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db);
  db.exec(`
    DROP INDEX IF EXISTS checks_expiry_idx;
    INSERT INTO checks(id,payload,created_at,expires_at) VALUES('expired', '{}', '1999-01-01', '2000-01-01');
    INSERT INTO checks(id,payload,created_at,expires_at) VALUES('live', '{}', '2026-01-01', '2099-01-01');
  `);
  migrate(db);
  migrate(db);
  assert.deepEqual(db.prepare("SELECT id FROM checks").all().map(row => row.id), ["live"]);
  const steps = db.prepare(
    "EXPLAIN QUERY PLAN DELETE FROM checks WHERE expires_at IS NOT NULL AND expires_at <= ?",
  ).all(new Date().toISOString());
  assert.ok(steps.some(row => String(row.detail).includes("SEARCH checks USING INDEX checks_expiry_idx")));
});
