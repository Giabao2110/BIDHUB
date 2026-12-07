import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request as upstreamRequest } from 'node:http';
import { createServer as reservePort } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import { io, type Socket } from 'socket.io-client';
import { runMigrations } from '../src/database/migrations.js';

test('lost bid response survives API process restart with user-scoped replay and REST reconnect', { timeout: 60_000 }, async t => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'TEST_DATABASE_URL must target a disposable test database');
  assert.ok(['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(connectionString).hostname), 'Restart regression requires a loopback test database');
  const schema = `restart_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = new pg.Pool({ connectionString: url.toString(), connectionTimeoutMillis: 3000 });
  const trace: Record<string, unknown>[] = [];
  const logs: string[] = [];
  let passed = false;
  let child: ChildProcess | undefined;
  let observer: Socket | undefined;
  let dropNextBid = true;
  let droppedStatus: number | undefined;
  // Reserve both distinct ephemeral ports together; release only immediately before boot.
  const reservations = [reservePort(), reservePort()];
  const ports: number[] = [];
  let apiPort = 0;
  let apiOrigin = '';
  const proxy = createServer((request, response) => {
    const upstream = upstreamRequest(new URL(request.url!, apiOrigin), {
      method: request.method, headers: { ...request.headers, host: `127.0.0.1:${apiPort}` },
    }, result => {
      if (dropNextBid && request.method === 'POST' && /\/bids$/.test(request.url!) && result.statusCode === 201) {
        dropNextBid = false;
        result.resume();
        result.once('end', () => { droppedStatus = result.statusCode; response.destroy(); });
      } else {
        response.writeHead(result.statusCode!, result.headers);
        result.pipe(response);
      }
    });
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  });
  async function stopApi() {
    const current = child;
    if (!current || current.exitCode !== null || current.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => reject(new Error('Owned API process did not exit')), 5000);
      current.once('exit', () => { clearTimeout(timer); resolve(); });
      current.kill('SIGKILL'); // Abrupt process exit, not an in-memory application reset.
    });
  }
  t.after(async () => {
    observer?.disconnect();
    const cleanupErrors: string[] = [];
    async function clean(label: string, work: () => Promise<unknown>) {
      try { await work(); } catch { cleanupErrors.push(label); }
    }
    await clean('owned API process', stopApi);
    await clean('port reservations', async () => {
      await Promise.all(reservations.map(server => new Promise<void>(resolve => {
        if (server.listening) server.close(() => resolve()); else resolve();
      })));
    });
    await clean('loopback response proxy', async () => {
      if (proxy.listening) {
        proxy.closeAllConnections();
        await new Promise<void>(resolve => proxy.close(() => resolve()));
      }
    });
    await clean('fixture DB pool', () => db.end());
    await clean('fixture schema', () => admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
    await clean('admin DB pool', () => admin.end());
    try {
      const output = process.env.BIDHUB_RESTART_OUTPUT;
      if (output) {
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, JSON.stringify({ schema: 'bidhub-restart-regression-v1', passed: passed && cleanupErrors.length === 0,
          cleanup: { status: cleanupErrors.length ? 'incomplete' : 'complete', errors: cleanupErrors }, trace,
          environment: 'Real server.ts child processes; HTTP response-dropping loopback proxy; PostgreSQL disposable schema; Socket.IO',
          limits: ['Local fixture only; proxy loses response after receiving upstream201', 'One API crash/reboot, database process remains running',
            'Fresh CSRF required after restart; sessions and idempotency persist in PostgreSQL', 'No durable Socket.IO outbox, public Azure traffic or human mastery assessment'],
          humanCompleted: false }, null, 2) + '\n');
        const password = new URL(connectionString).password;
        await writeFile(output + '.api.log', logs.join('').replaceAll(connectionString, '[test database]').replaceAll(password || '__no_password__', '[redacted]'));
      }
    } finally {
      assert.deepEqual(cleanupErrors, [], 'All owned test resources must be cleaned');
    }
  });
  ports.push(...await Promise.all(reservations.map(server => new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      resolve(address.port);
    });
  }))));
  apiPort = ports[0]!;
  apiOrigin = `http://127.0.0.1:${apiPort}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  await runMigrations(db);
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== 'string');
  const webOrigin = `http://127.0.0.1:${proxyAddress.port}`;
  await Promise.all(reservations.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  async function boot() {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(apiPort), METRICS_PORT: String(ports[1]),
      DATABASE_URL: url.toString(), WEB_ORIGIN: webOrigin };
    delete env.NODE_OPTIONS;
    delete env.TRUST_WEB_PROXY;
    delete env.PGOPTIONS;
    child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let startupLog = '';
    child.stdout!.on('data', chunk => {
      startupLog = (startupLog + chunk.toString()).slice(-96_000);
      if (logs.join('').length < 96_000) logs.push(chunk.toString());
    });
    child.stderr!.on('data', chunk => { if (logs.join('').length < 96_000) logs.push(chunk.toString()); });
    let startupError: Error | undefined;
    child.once('error', error => { startupError = error; });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (startupError) throw startupError;
      assert.equal(child.exitCode, null, 'API must not exit during startup');
      // A reserved free port is released before spawn; wait for OUR child to bind
      // before probing, so a competing process cannot be mistaken for this API.
      if (!startupLog.includes('"event":"server_started"')) { await setTimeout(50); continue; }
      try {
        const response = await fetch(`${apiOrigin}/api/v1/health/ready`, { signal: AbortSignal.timeout(500) });
        const body = await response.json();
        if (response.status === 200 && body.status === 'ready') return child.pid;
      } catch { /* Only loopback readiness; bounded startup wait. */ }
      await setTimeout(50);
    }
    assert.fail('API readiness timed out');
  }
  function agent() {
    const cookies = new Map<string, string>();
    async function send(path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      headers.set('Origin', webOrigin);
      if (init.body !== undefined) headers.set('Content-Type', 'application/json');
      if (cookies.size) headers.set('Cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      const response = await fetch(`${webOrigin}/api/v1${path}`, { ...init, headers, signal: AbortSignal.timeout(5000) });
      for (const cookie of response.headers.getSetCookie()) {
        const [name, value] = cookie.split(';')[0]!.split('=');
        assert.ok(name);
        if (value) cookies.set(name, value); else cookies.delete(name);
      }
      return response;
    }
    async function csrf() {
      const response = await send('/auth/csrf'); assert.equal(response.status, 200);
      return (await response.json()).csrfToken as string;
    }
    async function write(path: string, body: unknown) {
      return send(path, { method: 'POST', headers: { 'X-CSRF-Token': await csrf() }, body: JSON.stringify(body) });
    }
    return { send, csrf, write };
  }
  const firstPid = await boot();
  const seller = agent(); const bidder = agent(); const other = agent(); const guest = agent();
  const identities: string[] = [];
  for (const session of [seller, bidder, other]) {
    const response = await session.write('/auth/register', { email: `${randomUUID()}@example.invalid`, displayName: 'Restart fixture', password: 'restart-fixture-password' });
    assert.equal(response.status, 201); identities.push((await response.json()).user.id);
  }
  const categoryId = (await db.query("INSERT INTO categories(slug,name) VALUES('restart','Restart') RETURNING id")).rows[0].id;
  const draft = await seller.write('/auctions', { title: 'Restart fixture', description: 'Disposable restart regression', categoryId, imageUrl: null,
    openingPriceVnd: '100', minimumIncrementVnd: '10', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() });
  assert.equal(draft.status, 201);
  const auctionId = (await draft.json()).auction.id as string;
  const path = `/auctions/${auctionId}`;
  const published = await seller.write(`${path}/publish`, {}); assert.equal(published.status, 200); await published.arrayBuffer();
  observer = io(apiOrigin, { transports: ['websocket'], extraHeaders: { Origin: webOrigin }, autoConnect: false, reconnection: false });
  const events: { version: number; currentPriceVnd: string }[] = [];
  observer.on('auction:updated', ({ auction }) => events.push(auction));
  async function connect() {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); observer!.off('connect', success); observer!.off('connect_error', failure); };
      const success = () => { cleanup(); resolve(); };
      const failure = (error: Error) => { cleanup(); reject(error); };
      const timer = globalThis.setTimeout(() => { cleanup(); reject(new Error('Socket reconnect timed out')); }, 5000);
      observer!.once('connect', success);
      observer!.once('connect_error', failure);
      observer!.connect();
    });
    assert.deepEqual(await observer!.timeout(3000).emitWithAck('auction:join', { auctionId }), { ok: true });
  }
  async function waitEvents(count: number) {
    const deadline = Date.now() + 3000;
    while (events.length < count && Date.now() < deadline) await setTimeout(10);
    assert.equal(events.length, count);
  }
  await connect();
  const key = randomUUID(); const oldCsrf = await bidder.csrf();
  const bid = (session: ReturnType<typeof agent>, csrf: string, amount = '100', requestKey = key) => session.send(`${path}/bids`, {
    method: 'POST', headers: { 'X-CSRF-Token': csrf, 'Idempotency-Key': requestKey }, body: JSON.stringify({ amountVnd: amount }),
  });
  await assert.rejects(bid(bidder, oldCsrf), { name: 'TypeError' });
  assert.equal(droppedStatus, 201);
  await waitEvents(1);
  const { rows: [original] } = await db.query('SELECT id,bidder_id,amount_vnd FROM bids WHERE auction_id=$1', [auctionId]);
  assert.equal(original.bidder_id, identities[1]); assert.equal(original.amount_vnd, '100');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM bids WHERE auction_id=$1', [auctionId])).rows[0].n, 1);
  trace.push({ phase: 'response-lost-after-commit', upstreamStatus: 201, client: 'transport-error', sqlBids: 1, observerEvents: 1 });
  observer.disconnect();
  await stopApi();
  const secondPid = await boot(); assert.notEqual(firstPid, secondPid);
  await connect();
  const me = await bidder.send('/auth/me'); assert.equal(me.status, 200); await me.arrayBuffer();
  const stale = await bid(bidder, oldCsrf); assert.equal(stale.status, 403); assert.equal((await stale.json()).error.code, 'INVALID_CSRF');
  const anonymous = await bid(guest, await guest.csrf()); assert.equal(anonymous.status, 401); await anonymous.arrayBuffer();
  const csrf = await bidder.csrf();
  const replays = await Promise.all(Array.from({ length: 8 }, () => bid(bidder, csrf)));
  const bodies = await Promise.all(replays.map(async response => { assert.equal(response.status, 200); return response.json(); }));
  assert.ok(bodies.every(body => body.bidId === original.id));
  // Ordered socket ack is a delivery barrier for effects emitted before completed HTTP responses.
  assert.deepEqual(await observer.timeout(3000).emitWithAck('auction:join', { auctionId }), { ok: true });
  assert.equal(events.length, 1, 'concurrent replays do not emit another snapshot');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM bids WHERE bidder_id=$1 AND idempotency_key=$2', [identities[1], key])).rows[0].n, 1);
  trace.push({ phase: 'new-api-process-replay', processChanged: true, persistedSessionStatus: 200, staleCsrfStatus: 403,
    guestStatus: 401, concurrentReplays: 8, replayStatuses: replays.map(r => r.status), sameOriginalBidId: true, originalUserKeyRows: 1 });
  const conflicting = await bid(bidder, csrf, '110'); assert.equal(conflicting.status, 409); assert.equal((await conflicting.json()).error.code, 'IDEMPOTENCY_CONFLICT');
  observer.disconnect();
  const another = await bid(other, await other.csrf(), '110'); assert.equal(another.status, 201);
  const anotherBody = await another.json(); assert.notEqual(anotherBody.bidId, original.id);
  assert.equal(events.length, 1);
  await connect();
  const snapshot = await (await guest.send(path)).json();
  assert.equal(snapshot.auction.currentPriceVnd, '110');
  assert.equal(snapshot.auction.version, anotherBody.auction.version);
  const history = await (await guest.send(`${path}/bids`)).json(); assert.equal(history.total, 2);
  const replayLatest = await bid(bidder, csrf); assert.equal(replayLatest.status, 200);
  const latest = await replayLatest.json(); assert.equal(latest.bidId, original.id); assert.equal(latest.auction.currentPriceVnd, '110');
  assert.deepEqual(await observer.timeout(3000).emitWithAck('auction:join', { auctionId }), { ok: true });
  assert.equal(events.length, 1, 'replay and rejoin do not manufacture a public event');
  const live = await bid(bidder, csrf, '120', randomUUID()); assert.equal(live.status, 201); await live.arrayBuffer();
  await waitEvents(2); assert.equal(events[1]!.currentPriceVnd, '120');
  const { rows: [state] } = await db.query(`SELECT current_price_vnd,highest_bidder_id,
    (SELECT count(*)::int FROM bids WHERE auction_id=$1) AS bids,
    (SELECT count(*)::int FROM bids WHERE bidder_id=$2 AND idempotency_key=$3) AS original_key_rows,
    (SELECT count(*)::int FROM bids WHERE bidder_id=$4 AND idempotency_key=$3) AS other_key_rows
    FROM auctions WHERE id=$1`, [auctionId, identities[1], key, identities[2]]);
  assert.deepEqual(state, { current_price_vnd: '120', highest_bidder_id: identities[1], bids: 3, original_key_rows: 1, other_key_rows: 1 });
  trace.push({ phase: 'auth-scope-reconnect-and-live', changedPayloadStatus: 409, otherUserSameKeyStatus: 201,
    offlineEventMissed: true, restRecoveredPriceVnd: '110', replayReturnedOriginalIdAndCurrentPrice: true,
    livePriceVnd: '120', observerEvents: 2, sqlTotalBids: 3, originalUserKeyRows: 1, otherUserKeyRows: 1, priceWinnerConsistent: true });
  passed = true;
});
