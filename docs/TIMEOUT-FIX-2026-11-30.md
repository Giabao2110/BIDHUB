# BIDHUB — 60-bidder timeout diagnosis and fix, 30 November 2026

Follow-up to [the original bounded capacity report](CAPACITY-2026-11-30.md).
Target remained <https://bidhub.duckdns.org/>, on the same 2-vCPU / 4-GiB
Azure Students VM. No Azure upgrade, new resource/service, paid testing tool,
network exposure or spending-limit removal was performed.

## Root cause established by stage tracing

The original 60-request failure was in the **load generator's concurrent name
resolution**, before HTTP reached Nginx, not evidence of a database capacity
ceiling. A controlled 60-client comparison on the existing VM recorded:

- Default `fetch` DNS/connection path: 9 HTTP responses, 51 three-second
  timeouts; only nine connect/body-sent/header events.
- Node HTTPS with default DNS: 23 HTTP responses, 37 timeouts. Failed samples
  never reached the lookup-complete/TCP/TLS events. A successful sample spent
  1,848 ms of its 1,871 ms total in name resolution.
- Same public HTTPS hostname with the just-resolved address supplied to
  lookup: **all 60 TCP/TLS/HTTP requests completed**, p95 277.43 ms. Normal
  certificate verification and SNI remained enabled. Responses were 43 HTTP
  200 and 17 HTTP 429, exposing the next, independent protection boundary.
- Loopback routing with the same hostname/SNI and certificate validation also
  completed all 60 HTTP responses, p95 242.39 ms, with the same 43/17 split.

This isolates the DNS fan-out/lookup stage in the probe. It does not attribute
a defect to Azure's DNS service or claim every Internet client's DNS behaves
the same way. Node documents the OS lookup and thread-pool implications in
its [DNS implementation notes](https://nodejs.org/docs/latest-v24.x/api/dns.html#implementation-considerations).

Once requests could arrive, the old Nginx `burst=40 nodelay` rule returned
HTTP 429 for the excess. These explicit protection responses are distinct
from the earlier pre-HTTP timeouts.

## Changes and deployment

1. Added a single-flight DNS lookup cache with a 30-second lifetime and
   bounded reusable HTTP connections. It retains DNS family/hints, refreshes
   expired records, does not cache failures and returns independent answer
   arrays. The probe uses the IPv4 path matching this staging A record.
   It does not permanently pin the VM IP or disable certificate checks.
2. The probe still has a **three-second wall-clock deadline**, including the
   response body. No automatic HTTP bid retry or longer timeout was added
   to hide failed submissions.
3. Changed the inner proxy to `burst=80 delay=40`, keeping **20 requests/s**
   and the original immediate-burst threshold. Overflow can now wait in a
   finite queue rather than being immediately rejected. Traffic beyond the
   bounded allowance still receives 429. Authentication, CSRF, per-bidder
   limits, transaction locking and idempotency rules are unchanged.
   Nginx defines the separate burst/delay controls in its
   [official documentation](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html).

An isolated local proxy canary completed 60/60 health requests, p95 863.01 ms.
At burst 120 it still rejected 38 requests with HTTP 429, with no transport
timeouts. The canary container was removed without changing the local MVP.

The web image was rebuilt and deployed on the **existing Azure VM** after
`nginx -t` passed. The previous image was retained for rollback and readiness
was checked after replacement. API and DB containers were not replaced.
Effective live configuration confirmed `rate=20r/s`, `burst=80 delay=40`,
and `limit_req_status 429`. Proxy build/config source: `f4bcbc6`; final probe
source: `5a42e0b`.

One initial post-deploy probe stopped at its readiness bootstrap before
creating any fixtures. It is preserved in the evidence and is not counted as
a passing load test. Subsequent standalone DNS/HTTP checks succeeded; the
final fresh-process IPv4 probe below then completed the full workload.

## Retest on public HTTPS/WSS

At **12:13:04–12:13:40 Vietnam time** (05:13 UTC), 60 authenticated synthetic
bidders submitted the same price simultaneously with 50 room observers.
All three waves passed:

- **180/180 HTTP bid outcomes**, zero transport timeouts, zero HTTP 429/5xx.
- Each wave: exactly **1 HTTP 201 and 59 `409 BID_TOO_LOW`**, with exactly one
  new bid persisted. These conflicts are correct auction behavior.
- Response p95 by wave: **830.28 ms, 808.37 ms, 808.57 ms**.
- 50/50 observers received each committed snapshot. Delivery p95 by wave:
  192.82 ms, 58.58 ms and 51.04 ms.
- Whole-stage average VM CPU (including cooldowns): 8.9%; available RAM at
  stage end: 2,642 MiB.

The bid generator was co-located in the API container and went through the
public certificate-verified origin, not directly to the database/API port.
Those bid timings therefore exclude a remote client's Internet path.

The additional scheduled valid-bid scenario sent **six batches of ten bids
at one-second intervals** on ten independent synthetic auctions: 60/60
accepted and committed, p95 46.85 ms; elapsed time 5,047 ms from the first
batch through the last responses. This is a short scheduled-batch result,
not a long-duration bids/s guarantee.

An independent Windows client outside Azure then sent three health-read
bursts of 60 requests through public HTTPS: **180/180 HTTP 200**, no timeout
or 429; p95 1,231.75 ms for the cold first wave, then 854.17 and 854.58 ms.
The cold-wave DNS/TLS cost is included, not omitted. This is an external
transport check, not a remote authenticated-bidding measurement.

## Consistency, regression and final state

- Proxy access logs for the bid retest recorded **63 HTTP 201 and 177 HTTP
  409**, matching the three bid-race winners plus 60 valid scheduled bids.
- Final SQL: **183/183** synthetic users disabled, **0** active synthetic
  sessions; **33/33** synthetic auctions cancelled/private (cumulative across
  both capacity tasks), **0** stored price/highest-bidder mismatches. Fixtures
  are retained privately, not deleted. Real auctions were not changed.
- Temporary API-container probe files were removed. No load job remains.
  Public readiness returned `ready` after the test.
- Post-test VM container snapshot: API CPU 0.38%, web 0.00%, DB 0.09%.
- Four Node regressions passed for concurrent DNS/TTL, failure recovery,
  family/hints/cache isolation, and HTTP/body deadline handling. Local
  typecheck and syntax/diff checks passed. Public SPA, readiness, polling,
  WebSocket and rejected-Origin smoke passed in Node and Edge after rollout.
- CI includes the DNS regressions and a loopback proxy 60/120 burst smoke;
  it deliberately never runs these staging load probes.
- Both [push CI](https://github.com/Giabao2110/BIDHUB/actions/runs/46358042197)
  and [PR CI](https://github.com/Giabao2110/BIDHUB/actions/runs/46358158119)
  completed successfully on code commit `5a42e0b`, including PostgreSQL,
  browser flows, proxy queue/overload, Docker and loopback HTTPS/WSS checks.
- A final public auction-list read returned HTTP 200 and the original two
  public sample auctions; synthetic fixtures did not remain in that list.

Sanitized raw observations: [timeout-fix.json](evidence/2026-11-30/timeout-fix.json).
No cookies, session tokens, private env, VM identifiers or personal billing
details are in the report/evidence. Existing VM/disk/IP still use the existing
Students credit; this work introduced no Azure purchase or new paid service.

The new verified level is **60 simultaneous same-price bid attempts with
50 observers**, under this bounded test. It is not 60 successful bids per
second, an unlimited queue, a soak test, or a production SLA. Sustained
arrival above the shared 20r/s allowance can still fill the queue and receive
429. Login storms, many-client networks, large datasets and exhausted
B-series CPU credits remain outside this measurement.

AI assisted Bảo's infrastructure/integration work at the user's request.
Đạt retains backend/domain ownership; Phú retains frontend ownership.
Team review is still required before merging the source changes.
