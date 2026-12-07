import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { startTestApi } from './http.js';

// A deliberately small fixture benchmark, never an arbitrary URL load tool.
test('bounded local HTTP fixture benchmark', { timeout: 60_000 }, async t => {
  assert.ok(process.env.BIDHUB_BENCHMARK_OUTPUT, 'Use npm run verify:local for the output/DB safety contract');
  const f = await startTestApi(t);
  const seller = f.client();
  async function register(agent: ReturnType<typeof f.client>) {
    const response = await agent.write('/auth/register', 'POST', {
      email: `${randomUUID()}@example.invalid`, password: 'benchmark-fixture-password', displayName: 'Synthetic fixture',
    });
    assert.equal(response.status, 201);
    return (await response.json()).user.id as string;
  }
  const sellerId = await register(seller);
  const category = (await f.db.query("INSERT INTO categories(slug,name) VALUES('bench','Bench') RETURNING id")).rows[0].id;
  // Authenticated users have genuine DB-backed sessions; setup excluded from timing.
  const bidders = await Promise.all(Array.from({ length: 11 }, async () => {
    const agent = f.client();
    await register(agent);
    return { agent, csrf: await agent.csrf() };
  }));
  const { rows: auctions } = await f.db.query(`INSERT INTO auctions
    (seller_id,category_id,title,description,status,opening_price_vnd,current_price_vnd,minimum_increment_vnd,starts_at,ends_at,was_published)
    SELECT $1,$2,'Synthetic lot ' || n,'Fixture version 1','ACTIVE',100,100,10,
      clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour',true
    FROM generate_series(1,100) n RETURNING id`, [sellerId, category]);
  const samples: { phase: string; sequence: number; latencyMs: number; status: number | null; code: string | null; retryAfter: string | null; scheduleLagMs: number | null }[] = [];
  const phases: Record<string, unknown>[] = [];
  function summary(phase: string, start: number, config: Record<string, unknown>) {
    const durationMs = performance.now() - start;
    const values = samples.filter(sample => sample.phase === phase);
    const times = values.map(sample => sample.latencyMs).sort((a, b) => a - b);
    const outcomes: Record<string, number> = {};
    for (const sample of values) {
      const key = `${sample.status ?? 'transport'}:${sample.code ?? 'ok'}`;
      outcomes[key] = (outcomes[key] ?? 0) + 1;
    }
    const percentile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null;
    const result = { phase, ...config, requests: values.length, durationMs, completedRequestsPerSecond: values.length * 1000 / durationMs,
      outcomes, p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: times.at(-1),
      expected409: values.filter(x => x.status === 409 && x.code === 'BID_TOO_LOW').length,
      rateLimited429: values.filter(x => x.status === 429).length,
      server5xx: values.filter(x => x.status !== null && x.status >= 500).length,
      transportErrors: values.filter(x => x.status === null).length };
    phases.push(result);
    return result;
  }
  async function measure(phase: string, sequence: number, send: () => Promise<Response>, scheduledAt?: number) {
    const start = performance.now();
    const sample = { phase, sequence, latencyMs: 0, status: null as number | null, code: null as string | null,
      retryAfter: null as string | null, scheduleLagMs: scheduledAt === undefined ? null : Math.max(0, start - scheduledAt) };
    try {
      const response = await send();
      sample.status = response.status;
      sample.retryAfter = response.headers.get('retry-after');
      const body = await response.json();
      sample.code = body.error?.code ?? null;
      if (phase.startsWith('read') && response.status === 200) {
        assert.equal(body.total, 100);
        assert.equal(body.items.length, 20);
      }
    } catch (error) {
      sample.code = error instanceof assert.AssertionError ? 'INVALID_PAYLOAD' : 'TRANSPORT_OR_DECODE_ERROR';
    }
    sample.latencyMs = performance.now() - start;
    samples.push(sample);
    return sample;
  }
  const read = () => f.request('/auctions?page=1&pageSize=20', { signal: AbortSignal.timeout(3000) });
  for (let i = 0; i < 10; i++) {
    const response = await read();
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  let start = performance.now();
  let next = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < 100) await measure('read-closed-loop', next++, read);
  }));
  const closed = summary('read-closed-loop', start, { warmup: 10, maxConcurrency: 5, targetRatePerSecond: null, pacing: 'closed loop, 100 total' });
  start = performance.now();
  // Bounded open schedule: 20 requests at 5/s, <=20 outstanding; record dispatch lag.
  await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const scheduledAt = start + i * 200;
    await setTimeout(Math.max(0, scheduledAt - performance.now()));
    return measure('read-paced', i, read, scheduledAt);
  }));
  const paced = summary('read-paced', start, { warmup: 10, maxConcurrency: 20, targetRatePerSecond: 5, pacing: 'scheduled every 200ms, finite 20 requests' });
  const post = (bidder: typeof bidders[number], auctionId: string, key: string) => bidder.agent.send(`/auctions/${auctionId}/bids`, {
    method: 'POST', headers: { 'X-CSRF-Token': bidder.csrf, 'Idempotency-Key': key },
    body: '{"amountVnd":"100"}', signal: AbortSignal.timeout(3000),
  });
  start = performance.now();
  await Promise.all(bidders.slice(0,10).map((bidder, i) => measure('bid-same-price', i, () => post(bidder, auctions[0].id, randomUUID()))));
  const collision = summary('bid-same-price', start, { warmup: 0, maxConcurrency: 10, targetRatePerSecond: null, pacing: 'one synchronized wave' });
  const count = (await f.db.query('SELECT count(*)::int AS n FROM bids WHERE auction_id=$1', [auctions[0].id])).rows[0].n;
  const limiterKey = randomUUID();
  const limiterBidder = bidders[10];
  assert.ok(limiterBidder);
  start = performance.now();
  for (let i = 0; i < 31; i++) await measure('bid-limiter', i, () => post(limiterBidder, auctions[1].id, limiterKey));
  const limiter = summary('bid-limiter', start, { warmup: 0, maxConcurrency: 1, targetRatePerSecond: null,
    pacing: '31 immediate sequential attempts by one account, same key; 30/10s API limiter, no proxy' });
  const { rows: [invariants] } = await f.db.query(`SELECT
    (SELECT count(*)::int FROM bids WHERE auction_id=$1) AS collision_bids,
    (SELECT count(*)::int FROM bids WHERE auction_id=$2) AS limiter_bids,
    (SELECT count(*)::int FROM auctions a WHERE highest_bidder_id IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM bids b WHERE b.auction_id=a.id AND b.bidder_id=a.highest_bidder_id AND b.amount_vnd=a.current_price_vnd)) AS price_winner_mismatches`, [auctions[0].id, auctions[1].id]);
  const errors = samples.filter(x => x.code !== null && !['BID_TOO_LOW', 'RATE_LIMITED'].includes(x.code));
  const unexpected = samples.filter(x => x.phase.startsWith('read') ? x.status !== 200 || x.code !== null :
    x.phase === 'bid-same-price' ? !(x.status === 201 && x.code === null || x.status === 409 && x.code === 'BID_TOO_LOW') :
      !(x.status === 201 && x.code === null || x.status === 200 && x.code === null || x.status === 429 && x.code === 'RATE_LIMITED'));
  const passed = samples.length === 161 && closed.outcomes['200:ok'] === 100 && paced.outcomes['200:ok'] === 20 &&
    unexpected.length === 0 && count === 1 && collision.outcomes['201:ok'] === 1 && collision.expected409 === 9 &&
    limiter.outcomes['201:ok'] === 1 && limiter.outcomes['200:ok'] === 29 && limiter.rateLimited429 === 1 &&
    samples.some(x => x.status === 429 && Number(x.retryAfter) > 0) &&
    invariants.limiter_bids === 1 && invariants.price_winner_mismatches === 0 && errors.length === 0;
  await writeFile(process.env.BIDHUB_BENCHMARK_OUTPUT!, JSON.stringify({
    schema: 'bidhub-local-benchmark-v1', measuredAt: new Date().toISOString(), commit: process.env.BIDHUB_SOURCE_SHA,
    environment: { node: process.version, platform: process.platform, arch: process.arch,
      postgres: (await f.db.query('SHOW server_version')).rows[0].server_version,
      placement: `Node generator and API in same host process; PostgreSQL: ${process.env.BIDHUB_DATABASE_PLACEMENT ?? 'external dedicated test database, placement not supplied'}`,
      transport: 'plain HTTP numeric 127.0.0.1, no DNS/TLS/Nginx; genuine API/auth/SQL, fixtures only' },
    dataset: { version: 1, activeAuctions: 100, categories: 1, users: 12, initialBids: 0,
      pricesVnd: { opening: '100', increment: '10' }, setup: 'fresh unique schema, migrated; setup/auth excluded from measurement' },
    config: { requestDeadlineMs: 3000, retries: 0, maxMeasuredRequests: 161, warmupReads: 10,
      dnsConfounder: 'numeric loopback eliminates DNS; cannot validate or reproduce public DNS/TLS remediation',
      percentiles: 'nearest rank of all measured latencies including HTTP409/429 and transport errors; full body included' },
    phases, invariants, unexpectedOutcomes: unexpected.length, passed, samples,
    limits: ['Short local fixture run, no production capacity/user/SLA claim', 'Generator/API share Node event loop and host resources',
      'No browser, proxy, public network, DNS/TLS, large dataset, long soak or distributed workload',
      '429 is intentional API protection check, separate from business409 and server5xx',
      'Steady read phase is only 20 requests/3.8s schedule; no steady valid-bids/s guarantee'],
  }, null, 2) + '\n');
  assert.equal(passed, true, 'inspect raw benchmark output; assertions may reflect fixture/run failures, never hide them');
});
