# OfferSignal API

Optional TypeScript/Node service backed by SQLite for users who explicitly opt in to saving a privacy-reduced check result. The service rejects fields named `message`, `messageText`, and `rawMessage`; the frontend never sends the pasted job text.

## Run

Node.js 22.5+ is required for the built-in `node:sqlite` module.

```bash
cd backend
npm install
npm test
OFFERSIGNAL_CORS_ORIGIN=http://localhost:8080 npm start
```

Endpoints: `GET /healthz` for process liveness, `GET /readyz` for SQLite integrity/write readiness, `POST /api/v1/checks`, `GET /api/v1/checks/:id`, and `DELETE /api/v1/checks/:id` for explicit retention control. Point load balancer readiness checks at `/readyz`; it runs SQLite's limited-error quick check and a rolled-back write probe. Bodies are capped at 64 KiB, validated, rate-limited per client, CORS-scoped, and returned with defensive headers. `OFFERSIGNAL_CORS_ORIGIN` must be one exact `http://` or `https://` origin (no path, credentials, `null`, or `*`); an invalid value stops startup instead of silently weakening the browser boundary. Nested match summaries and actions have strict non-blank length bounds and are rejected rather than silently truncated. Saved summaries expire after 30 days by default; configure `OFFERSIGNAL_RETENTION_SECONDS` between 5 minutes and 365 days for a different privacy window. Expired rows are rejected during reads and purged during service activity and by an idle background cleanup loop. Configure `OFFERSIGNAL_CLEANUP_INTERVAL_SECONDS` between 60 seconds and 24 hours (one hour by default). Store the SQLite file on a protected volume and terminate TLS at a reverse proxy. This API stores a result summary only; it is not an identity-verification or scam verdict service.

Rate limiting uses the direct socket peer by default. Short-lived quota buckets
are stored in SQLite, shared across API workers, and keyed by an
installation-specific HMAC so plaintext client addresses are not retained. Old
buckets are removed as new requests arrive, and the table fails closed at
10,000 active client buckets. If and only if the API is
behind a reverse proxy, set `OFFERSIGNAL_TRUSTED_PROXIES` to that proxy's exact
IP addresses or CIDR networks, for example `127.0.0.1/32,::1/128`. The API then
walks `X-Forwarded-For` from the trusted edge and uses the first untrusted
address as the client key. Invalid configuration prevents startup; malformed or
overlong forwarding chains fall back to the socket peer. Never trust a broad
public network, and have the proxy replace—not append untrusted values to—the
incoming forwarding header. The SQLite limiter coordinates processes that
share the same database volume. Keep a trusted-edge limit as the first line of
defense for high-volume or multi-host deployments; SQLite is not a distributed
denial-of-service shield.

On startup the service creates an expiry index if missing, including after
restoring an older backup. Allow extra disk space and startup time for the
first build. Cleanup uses an indexed time range. Large expiry batches still
take the SQLite writer lock, and the readiness integrity scan still reads
the database. Send team requests straight to the final API origin because
the client rejects redirects and omits cookies.

### Recovering a lost save response

Upgrade all API workers before publishing the v15 client. Set the final API
origin in `config.js` before building, for example:

```js
globalThis.OFFERSIGNAL_API_BASE = 'https://api.offersignal.example';
```

The deployment check accepts that single assignment or the shipped
`globalThis.OFFERSIGNAL_API_BASE || '…'` fallback with line comments.
Add the exact API origin to the static site's `connect-src` for cross-origin
hosting. Forward `Idempotency-Key` on POST and allow it in CORS preflights.
Redact the header and request bodies from logs. Run `npm run deploy:check` from the project root
with the deployment arguments below to check the new preflight policy.

The optional key is 32 random bytes encoded as 64 lowercase hex characters.
Treat it as sensitive. Resending it with the same validated fields returns
201 with the original retrieval credentials and timestamps. A changed payload
returns 409. A malformed key returns 400. A missing key creates a fresh
record for legacy clients. Every attempt counts against the usual quota.

Startup migration 3 adds a nullable digest and unique index to the existing
table. Only the SHA-256 digest is stored alongside the copy. Deletion or
expiry removes the association, so a later POST can create another copy.
The browser keeps the pending key in page memory while the save is unconfirmed.
Backups can restore an earlier copy and its retry association.

### Readiness during recovery

After a migration or restore, check `GET /readyz` before routing traffic.
The probe checks all three migration records and the rate-limit salt, then tries
synthetic inserts into `checks` and `rate_limit_buckets` in one transaction.
It rolls back the transaction so probes consume no quota or saved storage.
A missing table, incompatible column, rejected insert or busy writer can
return a generic HTTP 503. Check `/healthz` separately for process liveness.

The probe uses a 100 ms SQLite busy timeout for acquiring the writer lock.
The integrity scan and disk I/O can take longer. Space out checks, allow
retries for brief contention and restrict probe traffic at the reverse proxy.
If failures persist, inspect the database and migration history before
returning the instance to service.

## Deployment check

After every host, CDN, proxy, API-origin, or security-policy change, run the
deployment audit against the public URLs:

```bash
npm run deploy:check -- \
  --static-url https://offersignal.example \
  --api-url https://api.offersignal.example
```

The audit reads the generated `dist/sw.js` release header as data and checks
the worker source and every offline file against that release. Both the app
root and `index.html` must serve the same HTML and enforce the static security
headers. Serve each asset with its expected MIME type and a cacheable policy.
The worker itself requires the separate revalidation policy in `_headers`. Keep each
file within 1 MiB. When changing the build list, update the audit paths and
fixtures together.

If a path fails integrity, check for a partial rollout or CDN rewriting. Publish
the entire configured build atomically, purge stale responses and rerun the
audit. A consistent release can still be stale or malicious. Compare the worker
with the trusted build artifact and test offline installation in a browser.

It fails unless the live client has the expected CSP, framing, MIME, referrer,
cross-origin, HSTS, and cache controls; `config.js` points at the tested API;
the service worker is not served from a long-lived cache; `/healthz` and
`/readyz` succeed with hardened API headers; and CORS accepts the exact client
origin without reflecting an unrelated origin. `--allow-http` exists only for
loopback smoke environments and cannot waive HTTPS for a remote host. Run this
from outside the production network as well as from the operator environment,
because CDN and edge policies can differ by route or point of presence.

## Backup and restore

Retention cleanup runs in-process every hour by default and also during relevant requests. Monitor database size; multi-process deployments may run the idempotent cleanup in each worker. The administration tool uses Node's SQLite online backup API, validates integrity, schema, migration state, and stored JSON, removes short-lived rate-limit buckets from the copy, writes through an atomic temporary file, refuses to overwrite an existing backup, and restricts new backup files to mode `0600`:

```bash
mkdir -p backups
cd backend
npm run db:verify
npm run db:backup -- \
  ../backups/offersignal-$(date -u +%Y%m%dT%H%M%SZ).sqlite
```

Enforce backup retention separately from saved-result expiry. The prune command
recognizes only the exact timestamped names above, verifies the newest
protected copies before selecting older ones, preserves at least `--keep`
copies, rejects symlinks and suspicious future timestamps, and is a dry run
unless `--apply` is present:

```bash
npm run db:prune -- ../backups --retention-days 35 --keep 3
npm run db:prune -- ../backups --retention-days 35 --keep 3 --apply
```

Schedule the apply form only after reviewing a dry run and monitoring its exit
status. The command ignores unrelated filenames and does not manage off-host
replicas; apply equivalent retention to encrypted replicas through the storage
provider. Keep at least one independently tested off-host recovery point.

Test restores on a non-production copy first. For an actual restore, stop the Node process, confirm that no process has the database open, and ensure a clean SQLite shutdown has removed `-wal`/`-shm` sidecars. The restore command requires an explicit acknowledgement, verifies the incoming backup, and retains a verified timestamped safety copy of the current database:

```bash
npm run db:restore -- \
  ../backups/offersignal-20261220T120000Z.sqlite \
  offersignal.sqlite \
  --confirm-service-stopped
npm run db:verify
```

Pass the database path as the second positional argument when `OFFERSIGNAL_DB_PATH` is not set. Backups contain privacy-reduced result summaries and bearer IDs; raw job-message text should never be present. Store backups outside the web root, encrypt them at rest, restrict access, exclude identifiers and paths from logs, and delete them according to the same retention policy. Replicate them off-host and regularly prove that a restored copy reaches `/readyz`; a backup that has never been restored is not a recovery plan.
