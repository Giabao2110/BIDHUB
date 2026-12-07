# Reproducible local integration and fixture benchmark

This consolidates existing team tests and adds HTTP/DB/socket assertions. It
does not change auction rules or UI. Đạt owns backend/auth/database/domain;
Phú owns UI; Bảo owns infrastructure/realtime/integration. AI assisted this
verification package; passing it does not establish personal explain-back.

## Run

Prerequisites: Node 24, npm 11, Docker Desktop **Linux containers**, cached
`postgres:17-alpine`, and a Playwright Chromium installation (or Edge on Windows).
No private `.env`, existing demo accounts, cloud credentials or running API are
needed. Use the lockfile:

```powershell
npm ci
# Only if the PostgreSQL image is absent:
docker pull postgres:17-alpine
# Windows with Edge installed; otherwise npx playwright install chromium
$env:PLAYWRIGHT_CHANNEL = 'msedge'
npm run verify:local
# Optional evidence destination, must be a NEW directory for each run:
npm run verify:local -- 'C:/temp/bidhub-run-01'
```

The command rejects TCP/SSH Docker endpoints before contacting the daemon,
honors DOCKER_CONTEXT precedence, creates a unique PostgreSQL container with
512 MiB/1 CPU limits, tmpfs storage and a random **127.0.0.1-only** host port.
It overrides TEST_DATABASE_URL for child processes and removes inherited
DATABASE_URL. Existing test helpers use distinct random schemas and drop them.
The owned container/anonymous volumes are removed in `finally`, including test
failure. No Compose demo/staging volume is reused. A hard process/host kill can
leave a container labelled `bidhub.scope=disposable-integration`; inspect its
name and remove only that owned container. The final manifest records cleanup.

It runs sequentially: workspace typecheck, integration-harness typecheck,
existing default unit tests, migration/seed/auth/categories/auction/bid/admin
PostgreSQL tests, new real HTTP/Socket.IO integration, existing isolated
Playwright client-realtime fixture tests, and the bounded benchmark. Browser
tests launch their own headless context, without controlling user tabs. Failure
stops the run with nonzero exit status. Per-step logs and `suite.json` preserve
what actually ran; `benchmark.json` contains aggregates and every timing sample.
This command does not run CI, deploy, or contact public Azure endpoints.
The existing CI workflow also invokes the two new tests against its existing
PostgreSQL service and uploads the fixture benchmark JSON; CI must actually run
before reporting that gate as passed on a new commit.

## Integration assertions (BH-1)

- Real HTTP register/session/CSRF, owner draft creation, private guest404,
  publish ACTIVE, real Socket.IO room join backed by PostgreSQL visibility.
- A real deferred PostgreSQL COMMIT failure yields HTTP500, no persisted bid,
  unchanged auction version, and no publish callback/event. That intentional
  failure belongs to correctness tests, not the benchmark's 5xx count.
- A test-owned HTTP server seam destroys the bid connection inside the
  after-commit callback, before response headers/body. The client observes a
  real transport error, then retries with the same key: HTTP200 replay, one SQL
  row/bid ID and one notification. The
  existing full-stack `scripts/smoke-browser-auctions.mjs` additionally aborts
  the browser response after server commit; it remains part of the historical
  MVP/CI evidence, not silently counted as rerun by this command.
- Notification checks the committed version from an independent DB connection.
  A disconnected socket misses a later event; reconnect rejoins then GETs REST
  to recover the latest version/price/history. Socket.IO is not an event replay
  log. Existing client tests cover stale response rejection and polling cleanup.
- Existing bid contention/COMMIT rollback/lifecycle tests are reused. Main
  `5d86ab5` already includes Đạt's deterministic admin bid-first/cancel-first
  races, SQL state/count/version assertions and audit rollback tests; these
  run unchanged. No duplicate admin assertion is added in this package, and
  finite tests do not prove every possible scheduler interleaving.

## Benchmark contract (BH-2)

Dataset v1: fresh schema; 100 ACTIVE synthetic auctions, one category, 12
synthetic users, opening price100 VND/increment10 VND, no initial bids. Genuine
HTTP/session/CSRF/database logic, no fixture route interception. Setup/auth and
10 sequential warmup reads are excluded from measured latency.

- Closed loop: 100 auction-list reads, at most5 in flight, no target request
  rate. Its measured throughput is completions divided by elapsed time.
- Paced reads: 20 requests scheduled every200ms (5/s offered rate), finite
  schedule, at most20 outstanding; dispatch lag stored per sample. This phase
  lasts about3.8s plus the final response, not a soak/capacity guarantee.
- Bid collision: one synchronized wave of10 authenticated accounts at the same
  opening price. Exactly1 HTTP201 and9 `409 BID_TOO_LOW` plus SQL count1.
- Limiter: a separate account sends31 immediate sequential attempts with the
  same key: 1 HTTP201,29 HTTP200 replays,1 HTTP429 with Retry-After, SQL count1.
  This verifies the per-account API limiter; it bypasses Nginx.

All timings include body consumption, with a3s request deadline and no HTTP
retries. p50/p95 use nearest rank, including409/429/error latencies. Each phase
has separate outcomes, expected business409, protection429, server5xx, a
transport count and decode-error sample codes. Invariants require no price/winner mismatch and no
unexpected outcomes. Valid conflicts are not successful new bids and not
infrastructure failures. Limiter429 is an intentional protection result.

Generator and API share one host Node process; PostgreSQL runs in local Docker.
Numeric loopback avoids DNS; there is no TLS, public network, Nginx, browser
rendering or separate generator host. Generator/API compete for the event loop
and host CPU. Report observed conditions, not maximum capacity or real users.

## Historical evidence and DNS confounders

The separate30Nov capacity and timeout worktrees contain the historical Azure
results (`fbd2ea8` and `da75706`). The first60-bidder probe had pre-HTTP DNS lookup
timeouts. Tracing lookup/TCP/TLS/headers and an address-supplied lookup isolated
generator DNS fan-out; cache/single-flight/connection reuse exposed the separate
proxy429 boundary. The bounded proxy queue was then retested on that staging
environment. Local numeric-loopback results here neither rerun nor validate
those DNS/TLS/proxy changes. Keep placement, cold/warm connections and expected
conflict counts attached to any historical number. Do not mix30Nov and02Dec
samples or translate simulated requests into real concurrent users.

## Explain-back (ALL-1, human-pending)

1. Why does a lost response not mean rollback? Show the original key and SQL
   row count; explain200 replay versus201 new bid and409 conflicting payload.
2. Draw the row-lock/commit/afterCommit sequence; explain why a deferred COMMIT
   error must not notify and why a publish error cannot undo committed data.
3. Explain the two cancel/bid serial orders and the resulting version/count.
4. Explain reconnect join → REST resync and version ordering; Socket.IO alone
   cannot restore an event missed during disconnect.
5. Distinguish target arrival rate, concurrency and observed throughput; the
   closed-loop run has backpressure. Explain409 vs429 vs5xx/transport errors.
6. Complexity: sort n timings O(n log n) for nearest-rank percentiles; memory
   O(n) for the intentionally capped161 samples. A Map/unique DB key supports
   deduplication, but in-memory dedup alone cannot protect concurrent processes.

Two-minute English rehearsal: “BidHub is a three-member university auction
project. My area is infrastructure, realtime and integration. Our backend uses
PostgreSQL transactions and an idempotency key so an uncertain response can be
retried without creating another bid. I verified rollback and notifications
after commit, and reconnecting clients resynchronize through REST. We packaged
these checks into a disposable local Docker suite. The fixture benchmark keeps
business conflicts, rate limiting and server errors separate. Its generator
shares the local process, so the timing is not a production capacity claim.”
Rephrase with personal actions Bảo can demonstrate; this text is a rehearsal,
not proof that Bảo has delivered it or independently implemented every test.
