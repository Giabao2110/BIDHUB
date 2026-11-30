import { io } from 'socket.io-client';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
const origin = 'https://bidhub.duckdns.org';
if (process.env.BIDHUB_ALLOW_CAPACITY_TEST !== origin) throw new Error('Explicit staging capacity opt-in required');
const output = process.argv[2];
if (!output) throw new Error('Provide a private result path');
const report = { startedAt:new Date().toISOString(), origin, generator:'Windows external client, one source IP',
  limits:{maxResponseBytes:20_000_000, maxRequests:1500, maxSockets:200, readThinkSeconds:5}, reads:[], sockets:[] };
let bytes=0, requests=0;
function stats(values) { const a=values.slice().sort((x,y)=>x-y); return {p50Ms:a.length?+a[Math.ceil(a.length*.5)-1].toFixed(2):null,p95Ms:a.length?+a[Math.ceil(a.length*.95)-1].toFixed(2):null}; }
async function request(path) {
  if (++requests>1500 || bytes>20_000_000) throw new Error('Traffic budget reached');
  const from=performance.now();
  try { const r=await fetch(origin+path,{signal:AbortSignal.timeout(3000)}); const body=await r.arrayBuffer(); bytes+=body.byteLength;
    return {status:r.status,ms:performance.now()-from,body:r.status===200?JSON.parse(new TextDecoder().decode(body)):null};
  } catch {return {status:'transport',ms:performance.now()-from};}
}
function save() {report.responseBytes=bytes;report.requests=requests;writeFileSync(output,JSON.stringify(report,null,2));}
try {
  const initial=await request('/api/v1/auctions?page=1&pageSize=20');
  if(initial.status!==200 || !initial.body.items.length) throw new Error('Populated staging list unavailable');
  const auctionId=initial.body.items[0].auction.id;
  if(typeof auctionId!=='string')throw new Error('Auction list contract mismatch');
  for(const actors of (process.argv[3]==='sockets' ? [] : [5,10,25,50,75,100])) {
    const results=[],start=performance.now();
    await Promise.all(Array.from({length:actors},async(_,i)=>{
      for(let cycle=0;cycle<3;cycle++) {
        await sleep(Math.max(0,start+cycle*5000+i*5000/actors-performance.now()));
        results.push(await request('/api/v1/auctions?page=1&pageSize=20'));
      }
    }));
    const successful=results.filter(x=>x.status===200), outcomes={};
    for(const r of results)outcomes[r.status]=(outcomes[r.status]??0)+1;
    const row={actors,thinkSeconds:5,attempts:results.length,elapsedMs:Math.round(performance.now()-start),
      outcomes,...stats(successful.map(x=>x.ms)),errorRate:1-successful.length/results.length};
    row.pass=row.errorRate<.01&&row.p95Ms<1000;
    report.reads.push(row);save();console.log(JSON.stringify({read:row}));
    if(!row.pass || (await request('/api/v1/health/ready')).status!==200)break;
    await sleep(2500);
  }
  for(const target of (process.argv[4]==='retry100'?[100]:[10,25,50,100,200])) {
    const clients=[],connections=[],joins=[];let disconnected=0;
    try {
      for(let i=0;i<target;i++) {
        const client=io(origin,{transports:['websocket'],extraHeaders:{Origin:origin},reconnection:false,timeout:3000});
        clients.push(client);const from=performance.now();
        connections.push(new Promise(resolve=>{
          client.once('connect',async()=>{
            try {const ack=await client.timeout(3000).emitWithAck('auction:join',{auctionId});joins.push(ack?.ok===true);}
            catch {joins.push(false);} resolve(performance.now()-from);
          });
          client.once('connect_error',()=>resolve(null));
        }));
        client.on('disconnect',()=>disconnected++);
        await sleep(process.argv[4]==='retry100'?200:75);
      }
      const timings=await Promise.all(connections);await sleep(8000);
      const row={target,connected:clients.filter(x=>x.connected).length,joined:joins.filter(Boolean).length,
        disconnectedDuringHold:disconnected,holdSeconds:8,...stats(timings.filter(x=>x!==null))};
      row.pass=row.connected===target&&row.joined===target&&disconnected===0;
      report.sockets.push(row);save();console.log(JSON.stringify({sockets:row}));
      if(!row.pass || (await request('/api/v1/health/ready')).status!==200)break;
    } finally {for(const c of clients)c.disconnect();}
    await sleep(2500);
  }
  report.finalReady=(await request('/api/v1/health/ready')).status===200;
} catch(error) {report.stopped=error.message;process.exitCode=1;}
finally {report.finishedAt=new Date().toISOString();save();}
