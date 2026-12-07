# Bid replay across a real API process restart

`apps/api/test/restart.test.ts` fills a coverage gap in the existing integration
suite. Domain code already persists sessions and bid idempotency in PostgreSQL;
this change verifies that behavior through two real `server.ts` child processes.
It adds no auction rule, UI flow, deployment or durable event outbox.

Run with Node24, installed lockfile dependencies and a **disposable loopback**
PostgreSQL17 test database, never staging credentials:

```powershell
# Set TEST_DATABASE_URL to your dedicated disposable local database first.
$env:BIDHUB_RESTART_OUTPUT = 'C:/temp/new-run/restart.json'
node --import tsx --test apps/api/test/restart.test.ts
```

`npm run verify:local` supplies an isolated Docker database and includes this
test beside the previous HTTP/socket test. The existing CI PostgreSQL service
also runs it and uploads the sanitized trace/API logs. Configuring CI does not
mean a new remote CI run has passed.

The test launches only loopback HTTP/API/metrics listeners. An HTTP proxy waits
for a complete upstream201 bid response, then destroys the client's connection.
It kills that owned API process and starts a new one against the same migrated
schema; the database process remains running. It checks:

- One original persisted bid and one observed committed snapshot before reboot.
- The session cookie still identifies the user after restart. The old CSRF
  token returns403; a fresh `/auth/csrf` token is required, as documented in
  AUTH.md. The application's client already fetches one before each write.
- Eight concurrent same-user/same-key retries all return200 with the original
  bid ID, SQL count1 for that user/key and no extra snapshot. An ordered room
  ack provides a barrier for synchronous effects enqueued before HTTP completion;
  it does not establish the absence of arbitrary delayed asynchronous effects.
- Guests cannot replay through authentication. Changed payload/same key returns
 409 IDEMPOTENCY_CONFLICT. A different authenticated user may use the same UUID
  for a new valid bid: uniqueness is `(bidder_id,idempotency_key)`, not key alone.
- A disconnected observer misses a later bid; after rejoin, REST recovers current
  state/history. An old key replays the original bid ID with the current snapshot.
  A final new live bid verifies publication on the new API process.

At the final checkpoint there are three legitimate bids overall: original100,
other-user110, new-intent120. The original user/key still has exactly one row.
Do not mistake a count scoped to a key for a guarantee that the auction has only
one bid forever.

Resources have explicit cleanup: disconnect observers, kill the owned API,
close proxy/port reservations, close pools and drop only the unique test schema.
The JSON report includes cleanup errors; `passed` cannot be true when cleanup
fails. No cookies, CSRF values or database URL are written into the trace.

The earlier integration test remains responsible for injected COMMIT failure
and independent-connection commit visibility. Together they verify bounded
failure paths; they do not prove all interleavings or exactly-once socket
delivery. Crash between COMMIT and emit can lose a notification; REST resync
remains necessary. This test does not crash PostgreSQL, exercise database
recovery/restore, measure production traffic or establish personal mastery.

Đạt owns backend/auth/database/auction rules; Phú owns UI; Bảo's contribution is
infrastructure/realtime/integration. This regression was prepared with agent
assistance; team review and Bảo's independent explain-back remain separate.
