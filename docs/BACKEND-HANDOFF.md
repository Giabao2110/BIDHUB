# Backend and database handoff

Scope: DB, authentication, auction reads/writes, bidding, lifecycle domain and
moderation. The baseline is main `5d86ab5` with PR #23 integrated. This handoff
accompanies additional BH-19 regression tests; it is not a release approval.

## Setup and verification

Use Node.js 24, the committed lockfile and PostgreSQL 17. Follow the root README
and [DATABASE.md](DATABASE.md) for environment configuration and migration.
Run `npm ci`, apply migrations twice, and seed only a disposable development
DB with a privately supplied `SEED_DEMO_PASSWORD`. The seed refuses production,
preserves existing credentials/history and does not refresh expired auctions.
Never reset a shared database just to refresh a demo.

[CONCURRENCY-TESTS.md](CONCURRENCY-TESTS.md) lists the complete backend regression
commands and maps invariants to tests. Supply `TEST_DATABASE_URL` separately;
default tests alone do not establish DB/concurrency acceptance. Test suites use
isolated schemas, real HTTP where applicable, and real PostgreSQL transactions.
Run contract fixtures separately:

```sh
node --import tsx --test docs/fixtures/auctions.test.ts
```

Record the exact checkout SHA, runtime versions, command results and zero/actual
skip counts. CI success and local execution are separate evidence. Browser,
load, backup/restore and deployment checks have their own runbook and owners.

## API and schema references

- [API-CONTRACT.md](API-CONTRACT.md): routes, request/response payloads and error codes.
- [AUTH.md](AUTH.md): seven-day session, cookie/CSRF flow and per-process limits.
- [DB-DOMAIN.md](DB-DOMAIN.md): ERD, money/time, publication visibility.
- [DATABASE.md](DATABASE.md): migrations, failure recovery, seed.
- [RUNBOOK.md](RUNBOOK.md): full-stack rehearsal, recovery and integration evidence.

Migration 001 is immutable; 002 validates winner tuples/nonnegative versions;
003 records publication history. Legacy cancelled rows without publication
proof remain private. Amounts are integer VND strings at the HTTP boundary,
PostgreSQL BIGINT in storage, and bigint for application arithmetic. Times use
UTC; server/database time decides eligibility, not browser countdown.

## Transaction walkthrough

**Bid:** authenticate on the server, check CSRF and input, lock the bidder with
`FOR NO KEY UPDATE`, then lock the auction `FOR UPDATE`. Resolve previous
idempotency keys, read the wall clock after waiting for locks and enforce
status/start/deadline/price/self-bid rules. Insert the bid and update price,
highest bidder, deadline and version on the same PostgreSQL client.

The first accepted bid can equal opening price; later bids require the current
price plus increment. An accepted bid in the last 30 seconds ensures at least
60 seconds remain. Retrying an accepted key returns the same bid ID and the
latest snapshot with HTTP 200, without another insert/event. Different amount
or auction with the same bidder/key conflicts. An account disabled later cannot
use its revoked session to replay a request.

**Close:** the existing lifecycle service locks due auction rows with
`SKIP LOCKED`, reads the clock after locking and writes exactly one result plus
terminal state/version in a transaction. A locked or extended auction is not
closed using an obsolete deadline. A missed SCHEDULED auction can catch up;
no-bid results have null winner, bid and price. The runner is Bảo's existing
implementation, not a second scheduler maintained here.

**Moderation:** cancellation serializes on the same auction row; terminal
auctions cannot be cancelled again. Account moderation uses a transaction
advisory lock and stable user-lock order, rechecks the actor, protects the last
active administrator and deletes sessions atomically with the audit entry.
Committed historical bids are retained after disable.

**Publication boundary:** `withTransaction` queues callbacks only after COMMIT
and client release. Failed DDL, audit insertion or even deferred COMMIT failure
must not publish accepted state. Notification failure after commit is logged;
it does not undo a committed bid. REST resync/version handling remains required.

## Backend demonstration, 2–3 minutes

Prepare a disposable migrated/seeded full stack following the runbook. Use
separate seller, bidder and administrator browser contexts. Keep passwords out
of screenshots, reports and terminal history. Refresh fixtures before rehearsal;
expired seed auctions are intentionally preserved on rerun.

1. Seller creates and publishes a short auction. A guest sees the published
   auction; another user cannot edit the draft. Explain `was_published`.
2. Bidder submits the opening price; show a rejected low bid and seller self-bid.
   Retry the accepted UUID key and show the same bid ID, no extra history row.
3. Submit a valid bid in the final 30 seconds; compare the server deadline and
   version before/after. Wait for closure, then show winner and a separate unsold
   seed result. A countdown alone is not proof of a stored result.
4. Administrator cancels another active auction or disables a bidder; show the
   blocked new request and retained prior history. Explain the audit transaction.

Use automated HTTP/DB suites as a reproducible fallback for races and rollback:
`test:bids-db` demonstrates same-price contention, retry, deadline/close and
COMMIT failure; `test:admin-db` demonstrates moderation orderings and audit
rollback. These tests do not replace the team's browser demonstration.

## Review and final acceptance

Bảo reviews transaction/locking, lifecycle callbacks and CI results; Phú checks
consumer-facing contract behavior when it changes. No API/schema changes are
introduced by the accompanying tests. Existing frontend/socket/infra work is
shared-team implementation and must not be claimed as a new backend contribution.

Before final acceptance: review/merge this regression change, run checks on the
resulting main SHA, resolve backend findings, then record the joint rehearsal
SHA and outcome. Report personal implementation separately from code review,
integration and verification of teammates' code. The local/CI backend checks do
not prove public staging, HTTPS reachability, production capacity, course
submission or release tagging. Those remain team acceptance items.
