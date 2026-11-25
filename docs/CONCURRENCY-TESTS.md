# PostgreSQL concurrency regression coverage

Use Node.js 24 and a disposable PostgreSQL 17 database. Follow
[DATABASE.md](DATABASE.md#dedicated-integration-database) to start it and set
`TEST_DATABASE_URL`. Never point these commands at staging or production.
Tests create isolated schemas and remove them afterward; interrupted runs may
leave schemas until the disposable database is removed.

From the repository root:

```sh
npm run test:db --workspace @bidhub/api
npm run test:auth-db --workspace @bidhub/api
npm run test:categories-db --workspace @bidhub/api
npm run test:auctions-db --workspace @bidhub/api
npm run test:bids-db --workspace @bidhub/api
npm run test:admin-db --workspace @bidhub/api
npm test
npm run typecheck
npm run build
```

Dedicated DB commands require the test URL. The default suite alone is not
concurrency acceptance; its lifecycle test can skip without the URL. Record
SHA, Node/PostgreSQL versions, commands, totals and skipped tests for a handoff.

## Coverage map

Paths below are relative to `apps/api/src/`.

| Invariant / ordering | Test location | Synchronization and assertions |
|---|---|---|
| Migration runners serialize; failure does not leak DDL/ledger/lock | database/migrations.test.ts | Concurrent runners; separate connection acquires released advisory lock; upgrade/retry |
| Seed preserves records on concurrent reruns | database/demo-seed.test.ts | Concurrent seeds; stored hashes/history and counts preserved |
| Session issuance versus disable | modules/auth/sessions.test.ts | Blocker barrier; disabled user gets no new session |
| Concurrent publish | modules/auctions/write.test.ts | Concurrent HTTP requests; one valid transition and database time checks |
| Ten same-price bids | modules/bids/bid-service.test.ts | Held auction row plus lock-waiter barrier; exactly one inserted bid/event |
| Same-key retry / cross-auction reuse | modules/bids/bid-service.test.ts | Concurrent service calls; one bid ID, latest replay snapshot, no extra event; conflicting reuse rejected |
| Deadline changes while bid waits | modules/bids/bid-service.test.ts | Held row, update deadline before release; post-lock wall clock rejects bid |
| Disable commits before waiting bid | modules/bids/bid-service.test.ts | Held user row and waiter barrier; no bid/event after disable |
| Late bid holds row before close | modules/bids/bid-service.test.ts | Test trigger/advisory barrier pauses bid; lifecycle skips locked row, then respects extended deadline |
| Close holds row before bid | modules/bids/bid-service.test.ts | Test result trigger pauses close with auction locked; both waiters observed before release; bid rejected, single no-bid result/event |
| Duplicate close / overdue scheduled / cancelled state | jobs/auction-lifecycle.test.ts; modules/bids/bid-service.test.ts | Concurrent workers and repeated calls; unique winner/no-bid result, catch-up, terminal preservation |
| Bid COMMIT failure | modules/bids/bid-service.test.ts | Deferred failure injection; bid/state rollback and no accepted event |
| Close COMMIT failure | modules/bids/bid-service.test.ts | Deferred result trigger fails after result/status writes; full rollback, no event; retry writes one correct result |
| Cancel holds row before close / close before cancel | modules/admin/concurrency.test.ts | Test UPDATE trigger pauses the first transaction with row locked; lifecycle SKIP LOCKED or HTTP cancel waits; assert terminal status/result/audit/event once |
| HTTP bid commits before disable | modules/admin/concurrency.test.ts | Bid INSERT trigger plus recursive blocker barrier; disable waits on bidder, accepted history survives, sessions revoked and later HTTP bid denied |
| Bid versus cancel, permission, session revoke, audit | modules/admin/routes.test.ts | Main baseline races HTTP requests with Promise.all; DB state/event assertions. Deterministic ordering and audit rollback coverage is pending in PR #23 |

## Pending review and remaining acceptance boundaries

[PR #23](https://github.com/Giabao2110/BIDHUB/pull/23), head `2716e42`, is
separate from this branch. On 25 November 2026 it was open, had no submitted
reviews, and both `verify` checks succeeded. It adds deterministic bid/cancel
queue ordering, last-admin self/cross-disable contention and injected audit
failure rollback tests. Do not count those tests as merged until integration.
Run this regression again on the combined main after that review and merge.

This matrix documents current coverage, not a claim that every possible
schedule is tested. The reverse disable-before-bid ordering has a direct service test, while
bid-before-disable additionally exercises real HTTP moderation. Pending PR #23
still needs integration and combined regression before closing BH-19. Successful tests do not establish
load latency, staging readiness, frontend recovery or production safety.

Barrier tests observe PostgreSQL lock waiters before releasing their blocker;
polling deadlines bound failure rather than assume an operation completed.
Failure triggers live only in the isolated test schema. Do not copy them into
application migrations. Existing transaction and lifecycle code is reused;
no scheduler runner, realtime transport or CI configuration is added.
