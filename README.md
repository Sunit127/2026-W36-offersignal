# OfferSignal

OfferSignal is a responsive, installable, local-first job-offer screening tool. Applicants paste a recruiter message and add a small amount of context; a transparent rules engine identifies documented payment, task, identity, pressure, and process patterns, then produces a verification checklist.

It does **not** declare an offer legitimate or fraudulent, identify a sender, replace law enforcement, or provide legal advice.

## User stories

- As a job seeker, I can pause and review an exciting message before sharing money or personal data.
- As a career adviser, I can explain exactly which patterns deserve verification.
- As a privacy-conscious user, I can analyze a message without uploading it or creating an account.
- As a user, I can save checks, reopen them, copy next steps, and export a privacy-reduced history.

## Architecture

OfferSignal has a dependency-free local-first client and an optional TypeScript/Node/SQLite service. `logic.js` contains the deterministic and unit-tested rules engine. `app.js` handles the UI and browser `localStorage`; saved checks can be exported and re-imported as validated JSON without restoring raw message text. When a local import still contains the original message, the deterministic rules are re-run before display so tampered scores, titles, matches, or actions are not trusted; privacy-reduced exports remain derived-data snapshots. `sw.js` caches the app shell for offline use. There is no AI provider, analytics, or external integration.

The rules return matched categories and their rationale rather than a black-box verdict. An independently verified official-careers-site match lowers the signal score but never marks an offer safe.

## Setup and run

Requirements: Node.js 20+ for the offline-first client.

```bash
npm install
npm run verify
npm run preview
```

Open `http://localhost:8080`. The manifest includes 192 px and 512 px maskable PNG icons, a stable app identity, and an app-relative scope for consistent installed presentation.

## Continuous verification

The checked-in [GitHub Actions workflow](.github/workflows/verify.yml) runs on every push to `main` and every pull request. It executes the exact frontend and backend commands below, a live privacy-safe API smoke test, high-severity npm audits for both lockfiles, and a tracked-file secret scan.

```bash
npm ci
npm run check
npm test
npm run build
npm run smoke
npx playwright install chromium
npm run test:browser
npm --prefix backend ci
npm run backend-test
npm audit --audit-level=high
npm --prefix backend audit --audit-level=high
```

The live API check starts the Node service on `127.0.0.1:8787`, waits for `/readyz`, stores a result summary, verifies raw message text is absent, fetches it by ID, deletes it, and confirms it is gone. The CI job is a guardrail, not a security guarantee; keep the default local-only mode, restrict CORS, and protect the SQLite volume in production.

## Offline verification

Run `npx playwright install chromium` and `npm run test:browser`. The offline
tests install the real worker, seed an unrelated cache, disconnect Chromium,
reload and run the sample. They also check that a query variant cannot replace
the offline configuration. Serve the shell at stable public URLs. Redirects,
private or no-store responses, and failed downloads prevent a new installation.
Set the public API origin in `config.js` before running `npm run build`.
Publish the entire `dist/` directory together. The v18 build embeds a SHA-256
digest for each offline file in `sw.js`. Both the directory URL and
`index.html` must serve the same HTML bytes. Disable CDN transformations
such as script injection and automatic minification. Rebuild after any change,
including a configuration edit. Serving the source tree directly skips these
build checks.

The browser checks each download against the worker's release during
installation. A missing file, an HTML fallback for a module or a file from
another build prevents activation. A working installation keeps its offline
files until a complete release takes over. Online requests still use the
network, so a partial deployment can disrupt online use. After deployment,
reload online, wait for the new worker to activate, disconnect and run the sample.
For a 502, 503 or 504 on a listed static URL without a query, the worker uses
its cached copy when available. Local work can continue with older guidance
during an outage. Team requests still require a functioning API.
Use a dedicated origin for each app because scripts on one origin share storage.

## Static deployment security

`npm run build` copies `_headers` into `dist/`. Static platforms that support
the Netlify-style headers file can consume it directly; on other hosts,
translate the same values into the host or reverse-proxy configuration. The
policy denies framing, plugins, inline scripts/styles, ambient browser
permissions, and off-origin connections. It also keeps unhashed application
files revalidated so privacy guidance and service-worker updates do not remain
stale. CI parses the policy, checks the document for incompatible inline code,
and runs the rendered browser suite with the built headers applied.

The checked-in `connect-src 'self'` policy supports local-only use and an API
reverse-proxied under the same origin. Set the API origin in `config.js`; its
empty default keeps team saving disabled. If the optional API is hosted on a
different origin, add only its exact HTTPS origin to `connect-src` and set the
API CORS origin to the exact static-site origin. Do not add wildcards,
`'unsafe-inline'`, or `'unsafe-eval'`. Deploy over HTTPS before relying on HSTS,
and confirm the live response after every host change:

```bash
curl -sSI https://offersignal.example/ | grep -Ei \
  'content-security-policy|strict-transport-security|x-content-type-options'
```

## Build and tests

```bash
npm run check   # JavaScript syntax checks
npm test        # Unit tests for critical matching and validation logic
npm run build   # Creates the static deployable dist/ directory
npm run preview # Serves dist/ locally with the production security headers
npm run smoke   # Serves dist/ and verifies its primary route and logic asset
npm run test:browser # Runs rendered keyboard, WCAG, recovery, and responsive checks
```

The browser suite uses Chromium and axe-core. Install its runtime once with
`npx playwright install chromium`; CI installs the browser and its Linux system
dependencies automatically.

No secrets or configuration are needed. `.env.example` only documents the optional smoke-test port.

## Local history recovery

This browser holds up to 30 checks. When the list is full, export your history and remove entries before saving more. Both manual saves and imports preserve existing records at capacity. Import a JSON export of up to 1 MiB. All entries must validate and fit together. A failed import leaves the stored list intact. Importing a duplicate creates a separate copy.

If the list has changed since you opened it, deleting one entry or clearing the list refreshes the cards and asks you to review them first. To discard unreadable history, preserve a backup, reload and confirm clearing the list. You can then import a valid backup. OfferSignal exports restore summaries only.

Tabs running this version take turns saving, importing and deleting on browsers with Web Locks. A queued change reads the latest list when its turn starts. If the browser rejects the lock, retry the action. Browsers without Web Locks and tabs running older versions can still overwrite simultaneous changes. Use one tab in those cases.

OfferSignal exports omit the source message and sender address. Labels, findings and actions are visible in exports. Imported snapshots can contain text supplied by the file author. The app labels them, disables checklist copying and team submission, and drops unknown fields. Reanalyze the original message to generate current guidance. Treat the score as a prompt for independent verification.

## Validation, errors, and accessibility

Offer labels, email format, and message length are validated. JSON imports are rejected before reading when they exceed 1 MiB. Helpful errors use an alert region. Results use a live region, keyboard focus is visible, fields and groups have labels, and the interface does not depend on color alone. Layouts adapt to narrow screens.

## Privacy and security

- Analysis runs entirely on the device; message text is never transmitted.
- Saved checks remain in this browser until deleted.
- JSON export deliberately omits original message bodies.
- Users are reminded to remove sensitive details before pasting.
- User-provided text is rendered with `textContent`, not HTML.
- No remote scripts, trackers, cookies, credentials, or hidden integrations.

## Evidence and rationale

The FTC reported in May 2026 that imposter scams remained the most reported scam type for the ninth year, with over one million 2025 reports and $3.5 billion in reported losses. FTC job-scam guidance warns about personal email accounts and requests for sensitive information before a real interview. The FBI’s 2025 IC3 report describes AI-assisted employment scams and almost $13 million in reported losses tied to AI-involved employment scams.

- [FTC — New trends in reports of imposter scams](https://consumer.ftc.gov/consumer-alerts/2026/05/new-trends-reports-imposter-scams)
- [FTC — Job scammers are looking to hire you](https://consumer.ftc.gov/consumer-alerts/2025/07/job-scammers-are-looking-hire-you)
- [FBI IC3 — 2025 Internet Crime Report](https://www.ic3.gov/AnnualReport/Reports/2025_IC3Report.pdf)

A local-first PWA is appropriate because job messages can contain sensitive personal context, users need immediate help on phones, and the core value does not require private databases or paid credentials.

## Limitations

- Rules can miss new tactics, euphemisms, images, non-English content, or off-message context.
- Matching language can appear in legitimate warnings or discussions; results are not proof.
- The app cannot verify identity, domains, company registrations, or job listings.
- Saved checks do not sync across devices.
- Guidance links are US-focused; users elsewhere should use their national reporting and identity-theft services.

## Responsible production path

Have fraud-prevention specialists review rules and wording; publish a versioned evidence map and update cadence; localize patterns and official reporting paths; test with job seekers and career counselors; add optional on-device multilingual models only after privacy and bias evaluation; conduct accessibility and threat-model reviews; and deploy over HTTPS with a strict Content Security Policy.

## Optional privacy-preserving backend

Use an exact HTTPS API origin. HTTP is accepted only for localhost, 127.0.0.1
or [::1] during development. Invalid configuration disables team actions.
This tab remembers one link per API origin. If the API changes, switch back
to the original configuration in the same tab and reload to manage its copy.
Expired links disappear locally. The server enforces its own expiry.

Before upgrading to the v16 shell, delete any active team copies you want
removed early or keep their retrieval URLs privately. Older tab entries lack
the issuing origin and are discarded on upgrade. Clearing a tab entry leaves
the server copy subject to its original retention period.

Configure the final API origin directly. Team requests omit cookies, bypass the
HTTP cache and stop at redirects. A ten-second deadline covers the request
and JSON download. If the save is unconfirmed, press the same team button
again on the displayed result before reloading. The upgraded API returns the original
link and expiry if the copy still exists. The app never retries automatically.
Reloading, generating another result, deleting the copy or letting it expire
starts a new save on the next submission. An inaccessible copy can persist
until retention cleanup.

The default client never uploads the pasted message. When a user explicitly opts in, the TypeScript/Node service in `backend/` stores only the label, channel, score, matched-pattern summaries, and next-step checklist in SQLite; raw message fields are rejected server-side.

```bash
cd backend
npm install
npm test
OFFERSIGNAL_CORS_ORIGIN=http://localhost:8080 npm start
```

Set `OFFERSIGNAL_API_BASE` in `config.js` to enable “Save result to team.” Without it, the app remains local-only. After an opt-in save, the client validates that the returned bearer ID is well formed and unexpired, then exposes a copyable retrieval URL and an explicit delete action. It keeps one active ID in tab-scoped `sessionStorage`, preserving deletion access across another analysis or a reload without placing the raw message or sender address in storage. A successful delete or closing the tab clears the local capability. The backend integration suite exercises this same frontend module against the live Node/SQLite service through create, retrieve, delete, and already-absent reconciliation. Users should treat the retrieval URL as sensitive. The API requires Node 22.5+ for `node:sqlite`, exposes `GET /healthz` for liveness, `GET /readyz` for SQLite integrity/write readiness, `POST /api/v1/checks`, `GET /api/v1/checks/:id`, and `DELETE /api/v1/checks/:id` for explicit retention control, and applies body limits, validation, rate limiting, CORS, and security headers. It stores no raw job-message text by default.

The [backend operations guide](backend/README.md#backup-and-restore) documents verified online backups and guarded restores. Backups contain privacy-reduced summaries and bearer IDs; keep them outside the web root on encrypted, access-controlled storage and regularly test recovery on a non-production copy.

Before routing production traffic, run the
[deployment check](backend/README.md#deployment-check) against the public static
and API URLs. It verifies the live CDN/header/CSP/cache/CORS/readiness contract;
passing local tests alone cannot prove that a hosting platform preserved it.
