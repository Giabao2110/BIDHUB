# BIDHUB

Real-Time Auction Platform — Web Application Development project.

## Current status

The December integration candidate combines the existing infrastructure/demo,
frontend acceptance and backend contention branches. See the
[final MVP release checklist](docs/FINAL-MVP-2026-12-08.md) for the exact scope,
reproduction commands and acceptance gates. A merged/tested candidate does not
by itself establish public deployment or the team's manual acceptance.

Staging deployed on 25 November 2026:
[BIDHUB on Azure + DuckDNS](https://bidhub.duckdns.org/).
HTTPS/WSS, two-browser registration/publish/bid, protected session cookies and
private database/API ports were checked against the real host. See
[deployment evidence and credit limits](docs/STAGING-VERIFICATION-2026-11-25.md).
This is a course demo using Azure Students credit, not permanent free hosting.

The [30 November timeout fix and bounded retest](docs/TIMEOUT-FIX-2026-11-30.md)
verified three waves of 60 same-price bidders with 50 observers after fixing
probe DNS fan-out and queuing finite proxy overflow. This is not a long-run
capacity or production SLA claim.

The API serves health, PostgreSQL-backed auth/CSRF, public auction reads, owner-only draft/publish, transactional bid placement, bid history and auction results. The auction detail client joins Socket.IO rooms, resyncs from REST and polls every 15 seconds when disconnected. It retries unconfirmed bids with the original key. Signed-in users can open My bids from the dashboard; administrators can look up auctions and accounts, cancel auctions and disable or enable accounts with an audit reason. The fixture preview is separate from the normal REST routes. Production deployment remains pending.

Public categories are available from PostgreSQL at `GET /api/v1/categories`.
Run `npm run test:categories-db --workspace @bidhub/api` with a dedicated
`TEST_DATABASE_URL` to verify the real HTTP endpoint, stable ordering, empty
results and sanitized database errors. This command is separate from `npm test`
and fails explicitly if its test database is not configured.

Run `npm run test:auth-db --workspace @bidhub/api` and
`npm run test:auctions-db --workspace @bidhub/api` with the same dedicated
`TEST_DATABASE_URL` to verify authentication and auction HTTP flows.

Frontend-only preview: `npm ci`, then `npm run dev:web`. Open `/preview/auctions`, `/preview/login`, `/preview/auctions/new` or `/preview/dashboard` without an API/database. All preview data is labelled as sample data; preview forms do not authenticate users or save auctions. Normal routes call the API and surface errors for unavailable operations.

## Team

- Lê Ngô Gia Bảo: lead, infrastructure, realtime, integration.
- Vũ Thành Đạt: backend, database, authentication and auction/bid rules.
- Phan Quang Phú: frontend, UI integration and end-to-end user flows.

## Start locally

For the complete seeded MVP (Admin, Seller, Bidder and sample auctions), run
`npm ci`, start Docker Desktop, then `npm run mvp`. Open
<http://127.0.0.1:18081>. Run `npm run mvp:accounts` **in your own terminal**
to view the generated local demo password. `npm run mvp:verify` exercises the
real browser/API/database flow; `npm run mvp:stop` preserves the demo database.
See [MVP demo instructions](docs/MVP-DEMO.md). These synthetic accounts exist
only in an isolated local Compose project, not on the public Azure website.

Requires Node.js 24, npm 11 and Docker Desktop (Linux containers) or a local PostgreSQL 17 instance.

1. `npm ci`
2. Copy `.env.example` to `.env` (PowerShell: `Copy-Item .env.example .env`).
3. `docker compose -f infra/compose.yaml up -d`
4. `npm run db:migrate`
5. Terminal 1: `npm run dev:api`
6. Terminal 2: `npm run dev:web`

Open http://localhost:5173. API liveness: http://localhost:3000/api/v1/health/live. Readiness requires PostgreSQL: http://localhost:3000/api/v1/health/ready.

`infra/compose.yaml` is a **local database configuration**, not production infrastructure. Production containers must bind the API to `0.0.0.0` internally and expose it only through the reverse proxy. Do not use the example database password in production.

## Checks

Run `npm run verify:local` for one local Docker PostgreSQL integration suite
and a bounded fixture benchmark, with per-step logs, raw samples and cleanup.
See [local integration prerequisites, assertions and benchmark limits](docs/LOCAL-INTEGRATION.md).

`npm run doctor` checks Node, installed dependencies, local env file, Docker Compose and the Docker Engine without changing the environment. A failure exits nonzero and prints the next setup step.

`npm run typecheck` · `npm test` · `npm run build`

Frontend checks: `npm run format:check --workspace @bidhub/web` and `npm run test:preview --workspace @bidhub/web`. For browser checks on Windows with Edge installed, set `$env:PLAYWRIGHT_CHANNEL = 'msedge'` first. The preview suite uses fixtures, not a live API/database.

Run `npm run test:realtime --workspace @bidhub/web` for the auction detail checks. The suite uses one browser worker, fixture REST responses and the Socket.IO room handlers on a loopback server. It covers stale snapshots, reconnect resync, polling fallback and cleanup without a database.

Run `npm run test:e2e-db --workspace @bidhub/web` with `TEST_DATABASE_URL`
pointing to a dedicated disposable PostgreSQL database for desktop/mobile
checks against the real API, database and scheduler. The suite creates and
removes its own schema, starts API/Vite on loopback, and requires port 5197.
See [live E2E setup and acceptance evidence](docs/ACCEPTANCE-2026-11-25.md).

## Working documents

- [Architecture, database and code ownership](docs/ARCHITECTURE.md)
- [Database migrations and PostgreSQL integration tests](docs/DATABASE.md)
- [HTTP authentication, CSRF and session tests](docs/AUTH.md)
- [API and realtime contract](docs/API-CONTRACT.md)
- [Detailed assignments and 8-week timeline](docs/TEAM-PLAN.md)
- [Operations and demo acceptance](docs/RUNBOOK.md)
- [Technical report and demo handoff](docs/DEMO-REPORT.md)
- [25 November acceptance evidence and remaining task checklist](docs/ACCEPTANCE-2026-11-25.md)
- [Bảo infrastructure/realtime implementation and deployment](docs/BAO-IMPLEMENTATION.md)
- [Monitoring dashboard, alerts and backup scheduling/retention](docs/MONITORING-OPERATIONS.md)
- [Bảo independent infrastructure progress and verification, 21 October](docs/BAO-VERIFICATION-2026-10-21.md)

Infrastructure update: auction room validation/caps, after-commit transaction helper, structured request logs, auction lifecycle scheduler and full-stack Docker/Nginx configuration are implemented. Local Docker builds, Nginx/socket smoke tests and a populated backup/restore exercise passed on 21 October; see the dated verification report for evidence and limits. Bid placement, cancellation and the lifecycle worker share the auction row lock, with PostgreSQL integration tests for their contention paths. Real-host TLS staging was deployed on 25 November; see the latest completion handoff for operational checks and remaining team acceptance.

The schedule targets 6 December 2026 provisionally; confirm the course's actual deadline. Money is stored as integer VND and serialized as strings. All times are UTC in storage/API; display in Asia/Ho_Chi_Minh.

Latest operational evidence and outstanding acceptance gates:
[26 November completion handoff](docs/COMPLETION-2026-11-26.md).
