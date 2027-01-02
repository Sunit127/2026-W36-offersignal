import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";

import {
  auditDeployment,
  DeploymentCheckError,
  normalizedBaseUrl,
} from "../src/deployment-check.ts";

const STATIC = "https://offersignal.example";
const API = "https://api.offersignal.example";

function productionResponses() {
  const staticHeaders = {
    "content-type": "text/html",
    "cache-control": "public, max-age=0, must-revalidate",
    "content-security-policy": [
      "default-src 'none'",
      "base-uri 'none'",
      `connect-src 'self' ${API}`,
      "frame-ancestors 'none'",
      "object-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
    ].join("; "),
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), geolocation=(), microphone=()",
    "referrer-policy": "no-referrer",
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
  const apiHeaders = {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "permissions-policy": "camera=(), geolocation=(), microphone=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
  const corsHeaders = {
    ...apiHeaders,
    "access-control-allow-origin": STATIC,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "Content-Type, Idempotency-Key",
  };
  const assets = [
    ["index.html", "app", "text/html"],
    ["config.js", `globalThis.OFFERSIGNAL_API_BASE = globalThis.OFFERSIGNAL_API_BASE || "${API}";`, "text/javascript"],
    ["styles.css", "css", "text/css"],
    ["app.js", "app", "text/javascript"],
    ["logic.js", "logic", "application/javascript"],
    ["team-api.js", "api", "text/javascript"],
    ["manifest.webmanifest", "{}", "application/manifest+json"],
    ["assets/offersignal-bg.svg", "svg", "image/svg+xml"],
    ["assets/icon-192.png", "192", "image/png"],
    ["assets/icon-512.png", "512", "image/png"],
  ];
  const integrity = Object.fromEntries(assets.map(([path, body]) => [
    "./" + path, "sha256-" + createHash("sha256").update(body).digest("base64"),
  ]));
  integrity["./"] = integrity["./index.html"];
  const worker = "self.skipWaiting();";
  const id = createHash("sha256").update(worker).update(JSON.stringify(integrity)).digest("hex");
  const release = JSON.stringify({ id, integrity });
  return new Map<string, Response>([
    ...assets.map(([path, body, mime]): [string, Response] => [
      `GET ${STATIC}/${path}`, new Response(body, { headers: path === "index.html" ? staticHeaders : { "content-type": mime } }),
    ]),
    [`GET ${STATIC}/`, new Response("app", { headers: staticHeaders })],
    [
      `GET ${STATIC}/sw.js`,
      new Response(`self.SHELL_RELEASE = ${release};\n${worker}`, {
        headers: {
          "cache-control": "no-cache, no-store, must-revalidate",
          "content-type": "text/javascript; charset=utf-8",
        },
      }),
    ],
    [
      `GET ${API}/healthz`,
      Response.json({ status: "ok" }, { headers: apiHeaders }),
    ],
    [
      `GET ${API}/readyz`,
      Response.json({ status: "ready" }, { headers: apiHeaders }),
    ],
    [
      `OPTIONS ${API}/api/v1/checks`,
      new Response(null, { status: 204, headers: corsHeaders }),
    ],
  ]);
}

function fetchFor(responses: ReturnType<typeof productionResponses>) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method || "GET";
    const url = String(input);
    const response = responses.get(`${method} ${url}`);
    assert.ok(response, `Unexpected request: ${method} ${url}`);
    const origin = new Headers(init?.headers).get("origin");
    if (origin === "https://deployment-check.invalid") {
      const headers = new Headers(response.headers);
      headers.set("access-control-allow-origin", STATIC);
      return new Response(null, { status: response.status, headers });
    }
    return response.clone();
  };
}

test("deployment audit accepts the complete live contract", async () => {
  const checks = await auditDeployment(STATIC, API, {
    fetchImpl: fetchFor(productionResponses()),
  });
  assert.equal(checks.at(-1), "exact-origin CORS policy");
});

test("deployment audit rejects policy drift and wrong client configuration", async () => {
  const policyResponses = productionResponses();
  policyResponses.set(
    `GET ${STATIC}/`,
    new Response("app", {
      headers: {
        ...Object.fromEntries(policyResponses.get(`GET ${STATIC}/`)!.headers),
        "content-security-policy": "default-src *; script-src 'unsafe-inline'",
      },
    }),
  );
  await assert.rejects(
    () => auditDeployment(STATIC, API, { fetchImpl: fetchFor(policyResponses) }),
    /Static CSP/,
  );

  const configResponses = productionResponses();
  configResponses.set(
    `GET ${STATIC}/config.js`,
    new Response('globalThis.OFFERSIGNAL_API_BASE = "";'),
  );
  await assert.rejects(
    () => auditDeployment(STATIC, API, { fetchImpl: fetchFor(configResponses) }),
    /Client apiBase/,
  );
});

test("deployment audit rejects missing retry support", async () => {
  const responses = productionResponses();
  const preflight = responses.get(`OPTIONS ${API}/api/v1/checks`)!;
  preflight.headers.set("access-control-allow-headers", "Content-Type");
  await assert.rejects(
    () => auditDeployment(STATIC, API, { fetchImpl: fetchFor(responses) }),
    /idempotency-key/,
  );
});

test("deployment audit rejects unready storage and permissive CORS", async () => {
  const readinessResponses = productionResponses();
  const ready = readinessResponses.get(`GET ${API}/readyz`)!;
  readinessResponses.set(
    `GET ${API}/readyz`,
    new Response('{"error":"database_not_ready"}', {
      status: 503,
      headers: ready.headers,
    }),
  );
  await assert.rejects(
    () => auditDeployment(STATIC, API, {
      fetchImpl: fetchFor(readinessResponses),
    }),
    /API readiness returned HTTP 503/,
  );

  const corsResponses = productionResponses();
  const reflectingFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const method = init?.method || "GET";
    const response = corsResponses.get(`${method} ${String(input)}`);
    assert.ok(response);
    if (method === "OPTIONS") {
      const headers = new Headers(response.headers);
      headers.set(
        "access-control-allow-origin",
        new Headers(init?.headers).get("origin") || "",
      );
      return new Response(null, { status: response.status, headers });
    }
    return response.clone();
  };
  await assert.rejects(
    () => auditDeployment(STATIC, API, { fetchImpl: reflectingFetch }),
    /reflects an untrusted/,
  );
});

test("HTTP override is loopback only", () => {
  assert.equal(
    normalizedBaseUrl("http://127.0.0.1:8080", true),
    "http://127.0.0.1:8080",
  );
  assert.throws(
    () => normalizedBaseUrl("http://offersignal.example", true),
    DeploymentCheckError,
  );
});


for (const path of ["logic.js", "", "assets/icon-512.png", "sw.js"]) {
  test(`deployment audit rejects mixed releases at /${path}`, async () => {
    const responses = productionResponses();
    const key = `GET ${STATIC}/${path}`;
    const original = responses.get(key)!;
    responses.set(key, new Response(await original.text() + "stale", { headers: original.headers }));
    await assert.rejects(
      auditDeployment(STATIC, API, { fetchImpl: fetchFor(responses) }),
      /integrity|release ID/,
    );
  });
}

for (const [header, value] of [
  ["content-type", "text/html"],
  ["cache-control", "public, private"],
  ["cache-control", "no-store"],
  ["vary", "*"],
]) {
  test(`deployment audit rejects styles.css with ${header} ${value}`, async () => {
    const responses = productionResponses();
    responses.get(`GET ${STATIC}/styles.css`)!.headers.set(header, value);
    await assert.rejects(
      auditDeployment(STATIC, API, { fetchImpl: fetchFor(responses) }),
      /styles\.css/,
    );
  });
}


test("the index alias must also enforce CSP", async () => {
  const responses = productionResponses();
  responses.get(`GET ${STATIC}/index.html`)!.headers.delete("content-security-policy");
  await assert.rejects(
    auditDeployment(STATIC, API, { fetchImpl: fetchFor(responses) }),
    /Static CSP/,
  );
});

test("large static assets fail closed", async () => {
  const responses = productionResponses();
  responses.set(`GET ${STATIC}/app.js`, new Response("x".repeat(1_048_577), {
    headers: { "content-type": "text/javascript" },
  }));
  await assert.rejects(
    auditDeployment(STATIC, API, { fetchImpl: fetchFor(responses) }),
    /app\.js exceeds/,
  );
});
