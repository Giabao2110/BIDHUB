// Operator-only bounded benchmark on the existing staging VM. Never print sessions.
import pg from 'pg';
import { randomUUID,randomBytes,createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { io } from 'socket.io-client';
const origin='https://bidhub.duckdns.org';
if(process.env.BIDHUB_ALLOW_CAPACITY_TEST!==origin)throw new Error('Explicit staging opt-in required');
const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:3,statement_timeout:5000});
const run=randomUUID(), users=[], auctions=[], sockets=[];
const report={startedAt:new Date().toISOString(),scope:'Public HTTPS/WSS from generator co-located in the existing API container; excludes registration/login and Internet client latency',
  caps:{users:61,auctions:11,watchers:50,maxHttpRequests:750,maxResponseBytes:10_000_000},bursts:[],steady:[]};
let requests=0,bytes=0;
const stats=v=>{const a=v.slice().sort((x,y)=>x-y);return {p50Ms:a.length?+a[Math.ceil(a.length*.5)-1].toFixed(2):null,p95Ms:a.length?+a[Math.ceil(a.length*.95)-1].toFixed(2):null};};
function host(){const v=readFileSync('/proc/stat','utf8').split('\n')[0].split(/\s+/).slice(1).map(Number);
 return {ticks:v.reduce((a,b)=>a+b,0),idle:v[3]+v[4],availableMiB:+readFileSync('/proc/meminfo','utf8').match(/MemAvailable:\s+(\d+)/)[1]/1024};}
function usage(a,b){return {cpuPercent:+(100*(1-(b.idle-a.idle)/(b.ticks-a.ticks))).toFixed(1),availableMiB:Math.round(b.availableMiB)};}
async function http(path,options={}){
 if(++requests>750||bytes>10_000_000)throw new Error('Traffic budget reached');
 const from=performance.now();
 try{const r=await fetch(origin+'/api/v1'+path,{...options,signal:AbortSignal.timeout(3000)});const body=await r.arrayBuffer();bytes+=body.byteLength;
  let data;try{data=JSON.parse(new TextDecoder().decode(body));}catch{}
  return {status:r.status,ms:performance.now()-from,data,cookies:r.headers.getSetCookie()};
 }catch{return {status:'transport',ms:performance.now()-from};}
}
function insist(ok,message){if(!ok)throw new Error(message);}
async function guard(a){const b=host(),observed=usage(a,b);insist(b.availableMiB>512&&observed.cpuPercent<80,'Resource stop threshold');
 insist((await http('/health/ready')).status===200,'Readiness stop threshold');return observed;}
try{
 insist((await http('/health/ready')).status===200,'Initial readiness failed');
 const category=(await db.query('SELECT id FROM categories ORDER BY id LIMIT 1')).rows[0]?.id;
 insist(category,'No category for test fixture');
 for(let i=0;i<61;i++){
  const id=randomUUID(),token=randomBytes(32).toString('base64url');
  await db.query("INSERT INTO users(id,email,password_hash,display_name) VALUES($1,$2,'capacity-no-password-login',$3)",[id,`capacity-${run}-${i}@example.invalid`,`Capacity test ${i}`]);
  users.push({id,token});
  await db.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,clock_timestamp()+interval '20 minutes')",[id,createHash('sha256').update(token).digest('hex')]);
 }
 for(let i=0;i<11;i++){
  const id=randomUUID();
  await db.query(`INSERT INTO auctions(id,seller_id,category_id,title,description,status,opening_price_vnd,current_price_vnd,minimum_increment_vnd,starts_at,ends_at,was_published)
   VALUES($1,$2,$3,$4,'Synthetic capacity verification; no payment or delivery.','ACTIVE',1000,1000,1,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '20 minutes',true)`,
   [id,users[0].id,category,`Capacity test ${run.slice(0,8)} ${i} — NOT A REAL SALE`]);auctions.push(id);
 }
 for(const u of users.slice(1)){
  u.cookie='__Host-bidhub_session='+u.token;
  const r=await http('/auth/csrf',{headers:{Cookie:u.cookie,Origin:origin}});
  insist(r.status===200&&r.data?.csrfToken,'Fixture CSRF preparation failed');
  u.csrf=r.data.csrfToken;u.cookie+='; '+r.cookies.find(x=>x.startsWith('__Host-bidhub_csrf=')).split(';')[0];await sleep(110);
 }
 let waveStart=0,events=[];
 for(let i=0;i<50;i++){
  const socket=io(origin,{transports:['websocket'],extraHeaders:{Origin:origin},reconnection:false,timeout:3000});sockets.push(socket);
  await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',()=>reject(new Error('Watcher connection failed')));});
  const ack=await socket.timeout(3000).emitWithAck('auction:join',{auctionId:auctions[0]});insist(ack.ok,'Watcher join failed');
  socket.on('auction:updated',()=>{if(waveStart)events.push({client:i,ms:performance.now()-waveStart});});await sleep(30);
 }
 report.watchers=50;
 async function bid(u,id,amount){return http('/auctions/'+id+'/bids',{method:'POST',headers:{Cookie:u.cookie,Origin:origin,'X-CSRF-Token':u.csrf,'Idempotency-Key':randomUUID(),'Content-Type':'application/json'},body:JSON.stringify({amountVnd:String(amount)})});}
 for(const concurrency of (process.env.BIDHUB_CAPACITY_DIAGNOSTIC==='60'?[60]:[5,10,20,40,60])){
  const startHost=host(),rows=[];
  for(let repeat=0;repeat<3;repeat++){
   await sleep(3000);
   const before=Number((await db.query('SELECT count(*) FROM bids WHERE auction_id=$1',[auctions[0]])).rows[0].count);
   const amount=Number((await db.query('SELECT current_price_vnd FROM auctions WHERE id=$1',[auctions[0]])).rows[0].current_price_vnd)+(before?1:0);
   events=[];waveStart=performance.now();
   const results=await Promise.all(users.slice(1,concurrency+1).map(u=>bid(u,auctions[0],amount)));
   await sleep(350);waveStart=0;
   const outcomes={};for(const r of results){const key=r.status===409?r.data?.error?.code??'409':String(r.status);outcomes[key]=(outcomes[key]??0)+1;}
   const accepted=results.filter(x=>x.status===201).length;
   const after=Number((await db.query('SELECT count(*) FROM bids WHERE auction_id=$1',[auctions[0]])).rows[0].count);
   insist(accepted===1&&after-before===1,'Bid consistency invariant failed');
   const unexpected=results.filter(x=>![201,409,429].includes(x.status)).length;
   rows.push({outcomes,...stats(results.map(x=>x.ms)),watchersReceiving:new Set(events.map(x=>x.client)).size,delivery:stats(events.map(x=>x.ms)),dbRowsAdded:after-before});
   if(unexpected){report.bursts.push({concurrency,waves:rows,resources:await guard(startHost),pass:false});
    throw new Error('Unexpected bid failure stop threshold');}
   if(results.some(x=>x.status===429))break;
  }
  const row={concurrency,waves:rows,resources:await guard(startHost)};
  row.pass=rows.length===3&&rows.every(x=>!x.outcomes['429']&&x.p95Ms<1000&&x.watchersReceiving===50&&x.delivery.p95Ms<1000);
  report.bursts.push(row);if(!row.pass)break;
 }
 await sleep(4000);
 const startHost=host(),results=[],start=performance.now();
 for(let cycle=0;cycle<6;cycle++){
  await sleep(Math.max(0,start+cycle*1000-performance.now()));
  results.push(...await Promise.all(users.slice(1,11).map((u,i)=>bid(u,auctions[i+1],1000+cycle))));
 }
 const committed=Number((await db.query('SELECT count(*) FROM bids WHERE auction_id=ANY($1::uuid[])',[auctions.slice(1)])).rows[0].count);
 report.steady.push({bidders:10,targetBidsPerSecond:10,cycles:6,attempts:results.length,accepted:results.filter(x=>x.status===201).length,
  committed,...stats(results.map(x=>x.ms)),resources:await guard(startHost),elapsedMs:Math.round(performance.now()-start)});
 insist(committed===60&&results.every(x=>x.status===201),'Steady valid-bid acceptance failed');
 const bad=Number((await db.query(`SELECT count(*) FROM auctions a WHERE id=ANY($1::uuid[]) AND
  (current_price_vnd<>(SELECT max(amount_vnd) FROM bids WHERE auction_id=a.id) OR highest_bidder_id<>(SELECT bidder_id FROM bids WHERE auction_id=a.id ORDER BY amount_vnd DESC LIMIT 1))`,[auctions])).rows[0].count);
 insist(bad===0,'Persisted price/winner mismatch');report.consistencyPass=true;
}catch(error){report.stopReason=error.message;process.exitCode=1;}
finally{
 for(const s of sockets)s.disconnect();
 try{
  if(auctions.length)await db.query("UPDATE auctions SET status='CANCELLED',was_published=false,version=version+1 WHERE id=ANY($1::uuid[]) AND seller_id=$2 AND NOT EXISTS(SELECT 1 FROM bids b WHERE b.auction_id=auctions.id AND NOT(b.bidder_id=ANY($3::uuid[])))",[auctions,users[0].id,users.map(x=>x.id)]);
  if(users.length){await db.query('UPDATE sessions SET expires_at=clock_timestamp() WHERE user_id=ANY($1::uuid[])',[users.map(x=>x.id)]);
   await db.query('UPDATE users SET disabled_at=clock_timestamp() WHERE id=ANY($1::uuid[])',[users.map(x=>x.id)]);}
  report.cleanup={syntheticAuctionsCancelled:auctions.length,syntheticUsersDisabled:users.length,sessionsExpired:true};
 }catch{report.cleanupFailed=true;process.exitCode=1;}
 await db.end();report.requests=requests;report.responseBytes=bytes;report.finishedAt=new Date().toISOString();console.log(JSON.stringify(report));
}
