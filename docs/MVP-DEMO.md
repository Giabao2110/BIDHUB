# BIDHUB MVP demo

The MVP includes registration/login/logout, persisted seller drafts and
publish, public browse/search/detail, transactional and idempotent bidding,
Socket.IO updates with REST recovery, late-bid extension, scheduler results,
personal auctions/bids and admin cancellation/account moderation.
`MEMBER` is the ordinary User role; the seller/bidder accounts both use it.

## Run the complete local application

Requires Node 24, npm 11 and Docker Desktop with Linux containers. The runner
requires a local Docker endpoint and binds only `127.0.0.1:18081`. It uses
the `bidhub-mvp-local` Compose project and its own PostgreSQL volume. No
Azure resources, live databases, `.env` file or public admin account change.

```sh
npm ci
npm run mvp
```

Open <http://127.0.0.1:18081>. Run this separately in your terminal to view
the generated password, then use different browser profiles for each account:

```sh
npm run mvp:accounts
```

- `admin@demo.bidhub.invalid`: ADMIN, open `/admin` for moderation.
- `seller@demo.bidhub.invalid`: MEMBER, create/manage auctions.
- `bidder@demo.bidhub.invalid`: MEMBER, bid and view `/dashboard/bids`.

The password is random per local installation, shared only by these synthetic
demo accounts, and stored in ignored `.bidhub-local/credentials.json`.
Do not upload that directory or paste its contents into issues/chat.
The runner does not print the password during ordinary startup or CI.

Startup builds real API/web images, starts PostgreSQL, applies migrations,
runs the existing insert-only demo seed and verifies SPA/readiness/socket
transport. Rerunning preserves passwords and auction history. Sample auctions
include draft, scheduled, active, sold, cancelled and unsold cases. Their
times are created on first seed; on later days create a new auction through
the UI to demonstrate an active session. No reset/deletion command is added.

## Verify and demonstrate

```sh
npm run mvp:verify
npm run mvp:status
npm run mvp:stop
```

On Windows with Edge installed, set `$env:PLAYWRIGHT_CHANNEL='msedge'` before
verification. Otherwise install Chromium using `npx playwright install chromium`.
Verification creates synthetic seller/bidder data in the local demo DB. It
checks publish, bid retries without duplicates, realtime price/cancellation,
REST fallback and room rejoin, personal bids, member denial from admin,
mobile admin moderation/session revocation, and sold/unsold results. It does
not publish or bid on the real Azure site.

For the manual demonstration: seller creates and publishes a new auction;
bidder places a bid in another profile; seller sees its price update. Show
the bidder's history and the prepared sold/unsold results. Admin can cancel
the synthetic auction with a reason; both users should see the cancellation.
For late-bid extension, create a short auction and bid in the last 30 seconds.
The scheduler, not the browser countdown, writes the final result.

`mvp:stop` stops only the local project and retains its volume and credentials.
If the credentials file is lost while the volume exists, startup refuses to
invent a new password. Restore the original private file. Do not delete or
replace a database to recover demo login credentials without reviewing it.

The public course staging remains <https://bidhub.duckdns.org/>. Its real
ADMIN account still requires the user's chosen registered email. Team review,
rehearsal and final release acceptance remain separate from this runnable MVP.
Implementation assistance by AI does not change team attribution in README.
