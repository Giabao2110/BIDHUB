import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { expectError, startTestApi } from '../../../test/http.js';
import { processAuctionLifecycle } from '../../jobs/auction-lifecycle.js';
import type { PublicAuctionSnapshot } from '../../realtime/publisher.js';

test('moderation preserves terminal states and committed bids across competing transactions', async t => {
  const events: PublicAuctionSnapshot[] = [];
  const { db, client } = await startTestApi(t, undefined, s => { events.push(s); });
  async function register(name: string) {
    const session = client();
    const response = await session.write('/auth/register', 'POST', {
      email: `${randomUUID()}@example.invalid`, password: 'fixture-password', displayName: name,
    });
    assert.equal(response.status, 201);
    return { session, id: (await response.json()).user.id as string };
  }
  const admin = await register('Admin');
  const seller = await register('Seller');
  await db.query("UPDATE users SET role='ADMIN' WHERE id=$1", [admin.id]);
  const category = (await db.query("INSERT INTO categories(slug,name) VALUES('race','Race') RETURNING id")).rows[0].id;
  async function auction(expired: boolean) {
    return (await db.query(`INSERT INTO auctions(seller_id,category_id,title,description,status,
      opening_price_vnd,current_price_vnd,minimum_increment_vnd,starts_at,ends_at,was_published)
      VALUES($1,$2,'Race','Race','ACTIVE',100,100,10,clock_timestamp()-interval '1 hour',
        clock_timestamp()+$3::interval,true) RETURNING id`, [seller.id, category, expired ? '-1 second' : '1 hour'])).rows[0].id as string;
  }
  const close = () => processAuctionLifecycle(db, s => { events.push(s); });
  const cancel = (id: string) => admin.session.write(`/admin/auctions/${id}/cancel`, 'POST', { reason: 'Concurrent close' });

  async function paused<T>(work: (wait: (count: number) => Promise<void>) => Promise<T>) {
    const locker = await db.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema(), 19))');
      const { rows: [{ pid }] } = await locker.query('SELECT pg_backend_pid() AS pid');
      return await work(async count => {
        const deadline = Date.now() + 5000;
        let observed: { waiting: number; pids: number[] } = { waiting: 0, pids: [] };
        while (Date.now() < deadline) {
          const { rows: [row] } = await db.query(`WITH RECURSIVE blocked(pid) AS (
            SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
            UNION SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))
          ) SELECT count(*)::integer AS waiting,
              coalesce(array_agg(pid ORDER BY pid), ARRAY[]::integer[]) AS pids FROM blocked`, [pid]);
          observed = row;
          if (row.waiting === count) return;
          await setTimeout(10);
        }
        assert.fail(`Barrier ${pid}: expected ${count} waiting transactions; observed ${JSON.stringify(observed)}`);
      });
    } finally {
      // Always release the pool connection, including when rollback itself fails.
      try { await locker.query('ROLLBACK'); }
      finally { locker.release(); }
    }
  }

  for (const first of ['cancel', 'close'] as const) {
    await t.test(`${first} holds the auction row before the competing lifecycle operation`, async () => {
      const id = await auction(true);
      await db.query(`CREATE FUNCTION pause_terminal_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(current_schema(),19)); RETURN NEW; END $$;
        CREATE TRIGGER pause_terminal_update BEFORE UPDATE ON auctions
        FOR EACH ROW EXECUTE FUNCTION pause_terminal_update()`);
      let closing: Promise<number> | undefined;
      let cancelling: Promise<Response> | undefined;
      try {
        await paused(async wait => {
          if (first === 'cancel') cancelling = cancel(id);
          else closing = close();
          await wait(1);
          if (first === 'cancel') assert.equal(await close(), 0); // SKIP LOCKED, never overtakes cancel.
          else { cancelling = cancel(id); await wait(2); }
          assert.equal(events.filter(e => e.id === id).length, 0);
        });
      } finally {
        await Promise.allSettled([closing, cancelling]);
        await db.query('DROP TRIGGER pause_terminal_update ON auctions');
        await db.query('DROP FUNCTION pause_terminal_update()');
      }
      assert.ok(cancelling);
      if (first === 'cancel') assert.equal((await cancelling).status, 200);
      else {
        assert.equal(await closing, 1);
        await expectError(await cancelling, 409, 'AUCTION_TERMINAL');
      }
      const status = first === 'cancel' ? 'CANCELLED' : 'ENDED';
      assert.deepEqual((await db.query('SELECT status,version FROM auctions WHERE id=$1', [id])).rows, [{ status, version: 1 }]);
      assert.equal((await db.query('SELECT 1 FROM audit_logs WHERE entity_id=$1', [id])).rowCount, first === 'cancel' ? 1 : 0);
      const results = (await db.query('SELECT winner_id,winning_bid_id,final_price_vnd FROM auction_results WHERE auction_id=$1', [id])).rows;
      assert.deepEqual(results, first === 'cancel' ? [] : [{ winner_id: null, winning_bid_id: null, final_price_vnd: null }]);
      assert.deepEqual(events.filter(e => e.id === id).map(e => [e.status,e.version]), [[status,1]]);
      assert.equal(await close(), 0);
      assert.equal(events.filter(e => e.id === id).length, 1);
    });
  }

  await t.test('HTTP bid committing before disable retains history while old sessions lose access', async () => {
    const bidder = await register('Bidder');
    const id = await auction(false);
    const token = await bidder.session.csrf();
    const bidPath = `/auctions/${id}/bids`;
    const submit = () => bidder.session.send(bidPath, { method: 'POST',
      headers: { 'X-CSRF-Token': token, 'Idempotency-Key': randomUUID() }, body: '{"amountVnd":"100"}' });
    await db.query(`CREATE FUNCTION pause_bid_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(current_schema(),19)); RETURN NEW; END $$;
      CREATE TRIGGER pause_bid_write BEFORE INSERT ON bids FOR EACH ROW EXECUTE FUNCTION pause_bid_write()`);
    let bidding: Promise<Response> | undefined;
    let disabling: Promise<Response> | undefined;
    try {
      await paused(async wait => {
        bidding = submit();
        await wait(1); // The real bid now holds bidder and auction row locks.
        disabling = admin.session.write(`/admin/users/${bidder.id}`, 'PATCH', { disabled: true, reason: 'After bid' });
        await wait(2); // Disable is blocked behind the bid, not just launched concurrently.
        assert.equal(events.filter(e => e.id === id).length, 0);
      });
    } finally {
      await Promise.allSettled([bidding, disabling]);
      await db.query('DROP TRIGGER pause_bid_write ON bids');
      await db.query('DROP FUNCTION pause_bid_write()');
    }
    assert.ok(bidding && disabling);
    const accepted = await bidding;
    assert.equal(accepted.status, 201);
    const body = await accepted.json();
    assert.equal((await disabling).status, 200);
    assert.deepEqual((await db.query('SELECT id,bidder_id,amount_vnd FROM bids WHERE auction_id=$1', [id])).rows,
      [{ id: body.bidId, bidder_id: bidder.id, amount_vnd: '100' }]);
    assert.deepEqual((await db.query('SELECT status,version,highest_bidder_id FROM auctions WHERE id=$1', [id])).rows,
      [{ status: 'ACTIVE', version: 1, highest_bidder_id: bidder.id }]);
    assert.ok((await db.query('SELECT disabled_at FROM users WHERE id=$1', [bidder.id])).rows[0].disabled_at);
    assert.equal((await db.query('SELECT 1 FROM sessions WHERE user_id=$1', [bidder.id])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='USER_DISABLED'", [bidder.id])).rowCount, 1);
    await expectError(await bidder.session.send('/auth/me'), 401, 'UNAUTHENTICATED');
    await expectError(await submit(), 401, 'UNAUTHENTICATED');
    assert.deepEqual(events.filter(e => e.id === id).map(e => [e.status,e.version]), [['ACTIVE',1]]);
    assert.equal((await db.query('SELECT 1 FROM bids WHERE auction_id=$1', [id])).rowCount, 1);
  });
});
