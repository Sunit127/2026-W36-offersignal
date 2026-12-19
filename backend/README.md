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

Rate limiting uses the direct socket peer by default. If and only if the API is
behind a reverse proxy, set `OFFERSIGNAL_TRUSTED_PROXIES` to that proxy's exact
IP addresses or CIDR networks, for example `127.0.0.1/32,::1/128`. The API then
walks `X-Forwarded-For` from the trusted edge and uses the first untrusted
address as the client key. Invalid configuration prevents startup; malformed or
overlong forwarding chains fall back to the socket peer. Never trust a broad
public network, and have the proxy replace—not append untrusted values to—the
incoming forwarding header. The built-in limiter remains per-process; enforce a
shared limit at the trusted edge before running multiple API processes.

## Backup and restore

Retention cleanup runs in-process every hour by default and also during relevant requests. Monitor database size; multi-process deployments may run the idempotent cleanup in each worker. Back up the SQLite file while the service is stopped (or use SQLite’s online backup command), keep backups access-controlled, and test restores:

```bash
mkdir -p backups
sqlite3 backend/offersignal.sqlite ".backup 'backups/offersignal.sqlite'"
sqlite3 backups/offersignal.sqlite "PRAGMA integrity_check;"
# Restore only after stopping Node and preserving the current file.
cp backend/offersignal.sqlite backend/offersignal.sqlite.before-restore
sqlite3 backend/offersignal.sqlite ".restore 'backups/offersignal.sqlite'"
```

Backups contain privacy-reduced result summaries and IDs. Encrypt them at rest, restrict file permissions, and delete them according to the same retention policy; raw job-message text should never be present.
