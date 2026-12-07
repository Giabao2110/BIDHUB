import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import test from 'node:test';
import { Server } from 'socket.io';
import { io as connect } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { startTestApi, expectError } from './http.js';
import { registerAuctionRooms } from '../src/realtime/auction-rooms.js';
import { createAuctionPublisher, type PublicAuctionSnapshot } from '../src/realtime/publisher.js';
import { publicAuctionExists } from '../src/modules/auctions/read.js';

test('real HTTP/DB/socket: commit visibility, lost response retry and reconnect REST resync', { timeout: 30_000 }, async t => {
  let emit: (snapshot: PublicAuctionSnapshot) => void = () => {};
  const committed: Promise<void>[] = [];
  let responseToDrop: ServerResponse | undefined;
  let dropped = false;
  let sockets: Server | undefined;
  let observer: Socket | undefined;
  // Register before the fixture's server/db cleanup, so upgrades cannot keep it alive.
  t.after(() => { observer?.disconnect(); sockets?.disconnectSockets(true); sockets?.engine.close(); });
  const f = await startTestApi(t, undefined, snapshot => {
    // Independent pool connection: this row must already be committed when notified.
    committed.push(f.db.query('SELECT version FROM auctions WHERE id=$1', [snapshot.id]).then(result => {
      assert.equal(result.rows[0].version, snapshot.version);
    }));
    emit(snapshot);
    if (responseToDrop) {
      responseToDrop.destroy(); // Bid committed; lose the real HTTP connection before headers/body.
      responseToDrop = undefined;
      dropped = true;
    }
  });
  sockets = new Server(f.server);
  registerAuctionRooms(sockets, id => publicAuctionExists(f.db, id));
  emit = createAuctionPublisher(sockets);
  observer = connect(f.origin, { transports: ['websocket'], autoConnect: false, reconnection: false });
  const events: PublicAuctionSnapshot[] = [];
  observer.on('auction:updated', ({ auction }) => events.push(auction));
  function waitFor(event: 'connect' | 'auction:updated') {
    assert.ok(observer);
    const socket = observer;
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); socket.off(event, success); socket.off('connect_error', failure); };
      const success = () => { cleanup(); resolve(); };
      const failure = () => { cleanup(); reject(new Error('Fixture socket connection failed')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`Fixture socket ${event} timeout`)); }, 5000);
      socket.once(event, success);
      socket.once('connect_error', failure);
    });
  }
  const seller = f.client();
  const bidder = f.client();
  for (const [agent, name] of [[seller, 'seller'], [bidder, 'bidder']] as const) {
    const response = await agent.write('/auth/register', 'POST', {
      email: `${randomUUID()}@example.invalid`, password: 'integration-fixture-password', displayName: name,
    });
    assert.equal(response.status, 201);
    await response.arrayBuffer();
    assert.equal((await agent.send('/auth/me')).status, 200);
  }
  const categoryId = (await f.db.query("INSERT INTO categories(slug,name) VALUES('integration','Integration') RETURNING id")).rows[0].id;
  const draftResponse = await seller.write('/auctions', 'POST', {
    title: 'Integration fixture', description: 'Disposable integration auction', categoryId, imageUrl: null,
    openingPriceVnd: '100', minimumIncrementVnd: '10',
    startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  assert.equal(draftResponse.status, 201);
  const { auction: draft } = await draftResponse.json();
  const path = `/auctions/${draft.id}`;
  await expectError(await f.request(path), 404, 'NOT_FOUND');
  const published = await seller.write(`${path}/publish`, 'POST');
  assert.equal(published.status, 200);
  const initial = (await published.json()).auction;
  assert.equal(initial.status, 'ACTIVE');
  async function join() {
    assert.ok(observer);
    const connected = waitFor('connect');
    observer.connect();
    await connected;
    assert.deepEqual(await observer.timeout(3000).emitWithAck('auction:join', { auctionId: draft.id }), { ok: true });
  }
  await join();
  const key = randomUUID();
  const csrf = await bidder.csrf();
  const bid = (amount: string, requestKey = key) => bidder.send(`${path}/bids`, {
    method: 'POST', headers: { 'X-CSRF-Token': csrf, 'Idempotency-Key': requestKey },
    body: JSON.stringify({ amountVnd: amount }),
  });
  // Real PostgreSQL deferred constraint failure: an UPDATE happens but COMMIT fails.
  await f.db.query(`CREATE FUNCTION reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture commit rejection' USING ERRCODE='23514'; END $$;
    CREATE CONSTRAINT TRIGGER reject_commit AFTER UPDATE ON auctions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_commit()`);
  await expectError(await bid('100'), 500, 'INTERNAL_ERROR');
  assert.equal((await f.db.query('SELECT count(*)::int AS n FROM bids')).rows[0].n, 0);
  assert.equal((await f.db.query('SELECT version FROM auctions WHERE id=$1', [draft.id])).rows[0].version, initial.version);
  assert.equal(events.length, 0);
  assert.equal(committed.length, 0);
  await f.db.query('DROP TRIGGER reject_commit ON auctions');
  let dropNext = true;
  f.server.prependListener('request', (request, response) => {
    if (dropNext && request.method === 'POST' && request.url === `/api/v1${path}/bids`) {
      dropNext = false;
      responseToDrop = response;
    }
  });
  const updated = waitFor('auction:updated');
  await assert.rejects(bid('100'), { name: 'TypeError' });
  assert.equal(dropped, true, 'test seam must destroy the committed HTTP response');
  await updated;
  const retry = await bid('100');
  assert.equal(retry.status, 200);
  const accepted = await retry.json();
  const { rows: bids } = await f.db.query('SELECT id,amount_vnd FROM bids WHERE auction_id=$1', [draft.id]);
  assert.deepEqual(bids, [{ id: accepted.bidId, amount_vnd: '100' }]);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.version, initial.version + 1);
  await Promise.all(committed);
  observer.disconnect();
  const offline = await bid('110', randomUUID());
  assert.equal(offline.status, 201);
  await offline.arrayBuffer();
  assert.equal(events.length, 1, 'disconnected observer misses the event');
  await join();
  const latest = await (await f.request(path)).json();
  assert.equal(latest.auction.version, initial.version + 2);
  assert.equal(latest.auction.currentPriceVnd, '110');
  assert.equal((await (await f.request(`${path}/bids`)).json()).total, 2);
  await Promise.all(committed);
  assert.equal(committed.length, 2, 'only successful new bids notify');
});
