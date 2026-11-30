import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { singleFlightLookup, capacityHttp } from './capacity-http.mjs';

test('60 concurrent clients share DNS resolution and refresh together after TTL', async () => {
  let calls = 0, time = 0;
  const lookup = singleFlightLookup({ now: () => time, ttlMs: 100, resolve: async () => {
    calls++; await new Promise(resolve => setTimeout(resolve, 10));
    return [{ address: calls === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }];
  } });
  const burst = () => Promise.all(Array.from({ length: 60 }, () => new Promise((resolve,reject) => {
    lookup('fixture.invalid', { all: true }, (error, result) => error ? reject(error) : resolve(result));
  })));
  assert.ok((await burst()).every(rows => rows[0].address === '127.0.0.1'));
  assert.equal(calls, 1);
  time = 101;
  assert.ok((await burst()).every(rows => rows[0].address === '127.0.0.2'));
  assert.equal(calls, 2);
});

test('failed DNS is not cached and a subsequent attempt can recover', async () => {
  let calls = 0;
  const lookup = singleFlightLookup({ resolve: async () => {
    if (++calls === 1) throw Object.assign(new Error('fixture DNS failure'), { code: 'EAI_AGAIN' });
    return [{ address: '127.0.0.1', family: 4 }];
  } });
  const run = () => new Promise((resolve,reject) => lookup('fixture.invalid', {}, (e,address) => e ? reject(e) : resolve(address)));
  await assert.rejects(run(), { code: 'EAI_AGAIN' });
  assert.equal(await run(), '127.0.0.1');
});

test('DNS family/hints remain intact and consumers cannot mutate cached answers', async () => {
  const seen=[];
  const lookup=singleFlightLookup({resolve:async(name,options)=>{seen.push(options);return [{address:'127.0.0.1',family:4}];}});
  const run=()=>new Promise((resolve,reject)=>lookup('fixture.invalid',{all:true,family:4,hints:32},(e,r)=>e?reject(e):resolve(r)));
  (await run()).pop();
  assert.equal((await run()).length,1);
  assert.equal(seen.length,1);
  assert.equal(seen[0].family,4);assert.equal(seen[0].hints,32);
});

test('transport preserves 60 HTTP outcomes and reports body timeout within the original deadline', async () => {
  const server = http.createServer((req,res) => {
    if(req.url === '/slow') { res.writeHead(200); res.flushHeaders(); return; }
    res.writeHead(req.url === '/limited' ? 429 : 201, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:true}));
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const client = capacityHttp('http://127.0.0.1:'+server.address().port, {timeoutMs:500});
  try {
    const rows = await Promise.all(Array.from({length:60},()=>client('/')));
    assert.equal(rows.filter(r=>r.status===201&&r.data.ok).length,60);
    assert.equal((await client('/limited')).status,429);
    const slow = await client('/slow');
    assert.equal(slow.code,'WALL_TIMEOUT'); assert.equal(slow.stage,'body');
    assert.ok(slow.ms<1500);
  } finally { client.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
});
