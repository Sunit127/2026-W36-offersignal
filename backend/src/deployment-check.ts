import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export class DeploymentCheckError extends Error {}

type FetchLike = (
  input: string | URL | globalThis.Request,
  init?: RequestInit,
) => Promise<Response>;

export function normalizedBaseUrl(value: string, allowHttp = false) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DeploymentCheckError(`Invalid deployment URL: ${value}`);
  }
  if (
    !["http:", "https:"].includes(parsed.protocol)
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new DeploymentCheckError(`Invalid deployment URL: ${value}`);
  }
  if (parsed.protocol !== "https:") {
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
      parsed.hostname,
    );
    if (!allowHttp || !loopback) {
      throw new DeploymentCheckError(
        "Deployment URLs must use HTTPS; --allow-http is loopback-only",
      );
    }
  }
  return value.replace(/\/+$/, "");
}

function originFor(value: string) {
  return new URL(value).origin;
}

function requireStatus(response: Response, expected: number[], label: string) {
  if (!expected.includes(response.status)) {
    throw new DeploymentCheckError(
      `${label} returned HTTP ${response.status}; expected ${expected.join("/")}`,
    );
  }
}

function requireHeader(
  response: Response,
  name: string,
  expected: string,
  label: string,
) {
  const actual = response.headers.get(name) || "";
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new DeploymentCheckError(
      `${label} must send ${name}: ${expected}; received ${actual || "<missing>"}`,
    );
  }
}

function requireTokens(value: string, tokens: string[], label: string) {
  const normalized = new Set(
    value.split(",").map((token) => token.trim().toLowerCase()),
  );
  const missing = tokens.filter((token) => !normalized.has(token.toLowerCase()));
  if (missing.length) {
    throw new DeploymentCheckError(`${label} is missing: ${missing.join(", ")}`);
  }
}

function parseCsp(value: string) {
  const directives = new Map<string, Set<string>>();
  for (const rawDirective of value.split(";")) {
    const parts = rawDirective.trim().split(/\s+/).filter(Boolean);
    if (parts.length) {
      directives.set(
        parts[0].toLowerCase(),
        new Set(parts.slice(1).map((part) => part.toLowerCase())),
      );
    }
  }
  return directives;
}

function checkStaticHeaders(response: Response, staticUrl: string, apiUrl: string) {
  const label = "Static application";
  requireStatus(response, [200], label);
  requireHeader(response, "X-Content-Type-Options", "nosniff", label);
  requireHeader(response, "X-Frame-Options", "DENY", label);
  requireHeader(response, "Referrer-Policy", "no-referrer", label);
  requireHeader(response, "Cross-Origin-Opener-Policy", "same-origin", label);
  requireHeader(response, "Cross-Origin-Resource-Policy", "same-origin", label);
  requireTokens(
    response.headers.get("permissions-policy") || "",
    ["camera=()", "geolocation=()", "microphone=()"],
    "Static Permissions-Policy",
  );
  if (new URL(staticUrl).protocol === "https:") {
    const hsts = (response.headers.get("strict-transport-security") || "")
      .toLowerCase();
    const match = hsts.match(/(?:^|;)\s*max-age=(\d+)(?:;|$)/);
    if (!match || Number(match[1]) < 31_536_000) {
      throw new DeploymentCheckError(
        "Static application HSTS max-age must be at least one year",
      );
    }
  }
  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  if (!cacheControl.includes("must-revalidate")) {
    throw new DeploymentCheckError("Static application must revalidate its app shell");
  }

  const serializedCsp = response.headers.get("content-security-policy") || "";
  const csp = parseCsp(serializedCsp);
  const exactDirectives = new Map([
    ["default-src", ["'none'"]],
    ["script-src", ["'self'"]],
    ["style-src", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'none'"]],
  ]);
  for (const [directive, tokens] of exactDirectives) {
    const values = csp.get(directive) || new Set();
    if (
      values.size !== tokens.length
      || !tokens.every((token) => values.has(token))
    ) {
      throw new DeploymentCheckError(
        `Static CSP must set only ${directive} ${tokens.join(" ")}`,
      );
    }
  }
  if (/['"]unsafe-(?:inline|eval)['"]/i.test(serializedCsp)) {
    throw new DeploymentCheckError("Static CSP must not allow unsafe inline/eval code");
  }

  const connectSources = csp.get("connect-src") || new Set();
  const apiOrigin = originFor(apiUrl).toLowerCase();
  const expectedConnectSources = originFor(staticUrl).toLowerCase() === apiOrigin
    ? new Set(["'self'"])
    : new Set(["'self'", apiOrigin]);
  if (
    connectSources.size !== expectedConnectSources.size
    || [...expectedConnectSources].some((source) => !connectSources.has(source))
  ) {
    throw new DeploymentCheckError(
      "Static CSP connect-src must contain only self and the API origin",
    );
  }
}

function checkApiHeaders(response: Response, label: string) {
  requireHeader(response, "Cache-Control", "no-store", label);
  requireHeader(response, "X-Content-Type-Options", "nosniff", label);
  requireHeader(response, "X-Frame-Options", "DENY", label);
  requireHeader(response, "Referrer-Policy", "no-referrer", label);
  requireTokens(
    response.headers.get("permissions-policy") || "",
    ["camera=()", "geolocation=()", "microphone=()"],
    `${label} Permissions-Policy`,
  );
  const csp = parseCsp(response.headers.get("content-security-policy") || "");
  const defaults = csp.get("default-src") || new Set();
  if (defaults.size !== 1 || !defaults.has("'none'")) {
    throw new DeploymentCheckError(`${label} must send default-src 'none'`);
  }
  const ancestors = csp.get("frame-ancestors") || new Set();
  if (ancestors.size !== 1 || !ancestors.has("'none'")) {
    throw new DeploymentCheckError(`${label} must send frame-ancestors 'none'`);
  }
}

async function checkJsonStatus(
  response: Response,
  expected: string,
  label: string,
) {
  requireStatus(response, [200], label);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new DeploymentCheckError(`${label} did not return valid JSON`);
  }
  if (
    !payload
    || typeof payload !== "object"
    || (payload as { status?: unknown }).status !== expected
    || Object.keys(payload).length !== 1
  ) {
    throw new DeploymentCheckError(`${label} returned an unexpected payload`);
  }
  checkApiHeaders(response, label);
}

async function fetchChecked(fetchImpl: FetchLike, url: string, init?: RequestInit) {
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: init?.signal || AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new DeploymentCheckError(`Could not reach ${url}: ${String(error)}`);
  }
}

// Mirror scripts/build.mjs in release order. Never follow paths from remote JavaScript.
const javascript = ["text/javascript", "application/javascript"];
const shellTypes = new Map([
  ["index.html", ["text/html"]],
  ["config.js", javascript],
  ["styles.css", ["text/css"]],
  ["app.js", javascript],
  ["logic.js", javascript],
  ["team-api.js", javascript],
  ["manifest.webmanifest", ["application/manifest+json", "application/json"]],
  ["assets/offersignal-bg.svg", ["image/svg+xml"]],
  ["assets/icon-192.png", ["image/png"]],
  ["assets/icon-512.png", ["image/png"]],
  ["", ["text/html"]],
]);

function mimeType(response: Response) {
  return (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
}

async function readAsset(response: Response, label: string) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.length;
      if (size > 1_048_576) {
        // A cloned response can wait for its other reader indefinitely on cancel.
        void reader.cancel().catch(() => {});
        throw new DeploymentCheckError(`${label} exceeds 1 MiB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function checkShellRelease(
  staticUrl: string,
  apiUrl: string,
  fetchImpl: FetchLike,
  root: Response,
  config: Response,
  configBytes: Buffer,
  worker: Response,
) {
  if (!javascript.includes(mimeType(worker))) {
    throw new DeploymentCheckError("sw.js must have a JavaScript MIME type");
  }
  const bytes = await readAsset(worker, "sw.js");
  const newline = bytes.indexOf(10);
  const header = bytes.subarray(0, newline).toString("utf8");
  const match = header.match(/^self\.SHELL_RELEASE = \{"id":"([a-f0-9]{64})","integrity":(\{.*\})\};$/);
  if (!match || newline < 0 || newline === bytes.length - 1) {
    throw new DeploymentCheckError("Missing or invalid sw.js release metadata");
  }
  const [, id, manifest] = match;
  const digest = createHash("sha256").update(bytes.subarray(newline + 1)).update(manifest);
  if (digest.digest("hex") !== id) throw new DeploymentCheckError("sw.js release ID mismatch");
  let integrity: Record<string, string>;
  try {
    integrity = JSON.parse(manifest);
  } catch {
    throw new DeploymentCheckError("Invalid sw.js integrity data");
  }
  const expected = [...shellTypes.keys()].map(path => "./" + path);
  if (JSON.stringify(Object.keys(integrity)) !== JSON.stringify(expected)) {
    throw new DeploymentCheckError("Unexpected sw.js integrity paths");
  }

  const known = new Map([["", root], ["config.js", config]]);
  for (const [path, types] of shellTypes) {
    const label = path || "/";
    const asset = known.get(path) ?? await fetchChecked(fetchImpl, staticUrl + "/" + path);
    requireStatus(asset, [200], label);
    if (path === "index.html") checkStaticHeaders(asset, staticUrl, apiUrl);
    if (!types.includes(mimeType(asset))) {
      throw new DeploymentCheckError(`${label} has an incompatible MIME type`);
    }
    const policy = asset.headers.get("cache-control") || "";
    if (/\b(private|no-store)\b/i.test(policy) || asset.headers.get("vary")?.includes("*")) {
      throw new DeploymentCheckError(`${label} cannot enter the offline cache`);
    }
    const body = asset === config ? configBytes : await readAsset(asset, label);
    const hash = createHash("sha256").update(body).digest("base64");
    if (integrity["./" + path] !== "sha256-" + hash) {
      throw new DeploymentCheckError(`${label} integrity mismatch with sw.js`);
    }
  }
}

export async function auditDeployment(
  staticValue: string,
  apiValue: string,
  options: { allowHttp?: boolean; fetchImpl?: FetchLike } = {},
) {
  const allowHttp = options.allowHttp || false;
  const fetchImpl = options.fetchImpl || fetch;
  const staticUrl = normalizedBaseUrl(staticValue, allowHttp);
  const apiUrl = normalizedBaseUrl(apiValue, allowHttp);
  const staticOrigin = originFor(staticUrl);

  const staticResponse = await fetchChecked(fetchImpl, staticUrl + "/");
  checkStaticHeaders(staticResponse, staticUrl, apiUrl);

  const configResponse = await fetchChecked(fetchImpl, staticUrl + "/config.js");
  requireStatus(configResponse, [200], "Client configuration");
  const configBytes = await readAsset(configResponse, "config.js");
  const configSource = configBytes.toString("utf8");
  // Accept the shipped fallback or a direct assignment. Never execute remote JS.
  const assignment = configSource.split(/\r?\n/)
    .filter(line => !line.trimStart().startsWith("//"))
    .join("\n").trim();
  const match = assignment.match(
    /^globalThis\.OFFERSIGNAL_API_BASE\s*=\s*(?:globalThis\.OFFERSIGNAL_API_BASE\s*\|\|\s*)?(['"])([^'"\s]*)\1\s*;?$/,
  );
  const configured = (match?.[2] || "").replace(/\/+$/, "");
  if (configured !== apiUrl) {
    throw new DeploymentCheckError(
      `Client apiBase is ${configured || "<empty>"}; expected ${apiUrl}`,
    );
  }

  const workerResponse = await fetchChecked(fetchImpl, staticUrl + "/sw.js");
  requireStatus(workerResponse, [200], "Service worker");
  requireTokens(
    workerResponse.headers.get("cache-control") || "",
    ["no-cache", "no-store", "must-revalidate"],
    "Service worker Cache-Control",
  );

  await checkShellRelease(
    staticUrl, apiUrl, fetchImpl, staticResponse, configResponse, configBytes, workerResponse,
  );

  const health = await fetchChecked(fetchImpl, apiUrl + "/healthz");
  await checkJsonStatus(health, "ok", "API liveness");
  const readiness = await fetchChecked(fetchImpl, apiUrl + "/readyz");
  await checkJsonStatus(readiness, "ready", "API readiness");

  const preflightHeaders = {
    Origin: staticOrigin,
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "Content-Type, Idempotency-Key",
  };
  const preflight = await fetchChecked(fetchImpl, apiUrl + "/api/v1/checks", {
    method: "OPTIONS",
    headers: preflightHeaders,
  });
  requireStatus(preflight, [200, 204], "API CORS preflight");
  requireHeader(
    preflight,
    "Access-Control-Allow-Origin",
    staticOrigin,
    "API CORS preflight",
  );
  requireTokens(
    preflight.headers.get("access-control-allow-methods") || "",
    ["post"],
    "API CORS methods",
  );
  requireTokens(
    preflight.headers.get("access-control-allow-headers") || "",
    ["content-type", "idempotency-key"],
    "API CORS headers",
  );

  const hostileOrigin = "https://deployment-check.invalid";
  const hostile = await fetchChecked(fetchImpl, apiUrl + "/api/v1/checks", {
    method: "OPTIONS",
    headers: { ...preflightHeaders, Origin: hostileOrigin },
  });
  if (
    (hostile.headers.get("access-control-allow-origin") || "").toLowerCase()
    === hostileOrigin
  ) {
    throw new DeploymentCheckError("API reflects an untrusted CORS origin");
  }

  return [
    "static security and cache headers",
    "frontend API configuration",
    "service-worker revalidation and offline release integrity",
    "API liveness and SQLite readiness",
    "exact-origin CORS policy",
  ];
}

function usage() {
  return "Usage: npm run deploy:check -- --static-url <url> --api-url <url> [--allow-http]";
}

function optionValue(args: string[], name: string) {
  const index = args.indexOf(name);
  return index === -1 ? "" : args[index + 1] || "";
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }
  const staticUrl = optionValue(args, "--static-url");
  const apiUrl = optionValue(args, "--api-url");
  if (!staticUrl || !apiUrl) {
    throw new DeploymentCheckError(usage());
  }
  const checks = await auditDeployment(staticUrl, apiUrl, {
    allowHttp: args.includes("--allow-http"),
  });
  console.log("OfferSignal deployment check passed:");
  for (const check of checks) console.log(`- ${check}`);
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : "";
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Deployment check failed: ${message}`);
    process.exitCode = 1;
  });
}
