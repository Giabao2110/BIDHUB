import https from 'node:https';
import dns from 'node:dns';
import dc from 'node:diagnostics_channel';
import { setTimeout as sleep } from 'node:timers/promises';
const origin='https://bidhub.duckdns.org';
if(process.env.BIDHUB_ALLOW_CAPACITY_TEST!==origin)throw new Error('Staging opt-in required');
const host=new URL(origin).hostname;
const report={startedAt:new Date().toISOString(),concurrency:60,timeoutMs:3000,phases:[]};
const resolved=await dns.promises.lookup(host,{all:true});
report.resolutionFamilies=resolved.map(x=>x.family);
const ipv4=resolved.find(x=>x.family===4)?.address;
if(!ipv4)throw new Error('IPv4 resolution unavailable');
let active;
const count=(key,value=1)=>{if(active)active[key]=(active[key]??0)+value;};
for(const [topic,key] of [['undici:client:beforeConnect','connectStarted'],['undici:client:connected','connected'],['undici:client:connectError','connectError'],['undici:request:bodySent','bodySent'],['undici:request:headers','headers']])dc.channel(topic).subscribe(()=>count(key));
function summary(rows){const times=rows.map(x=>x.ms).sort((a,b)=>a-b),outcomes={};for(const r of rows)outcomes[r.status]=(outcomes[r.status]??0)+1;
 return {outcomes,p95Ms:+times[Math.ceil(times.length*.95)-1].toFixed(2),rows};}
async function fetchPhase(){active={};const counters=active;
 const rows=await Promise.all(Array.from({length:60},async()=>{const start=performance.now();
  try{const r=await fetch(origin+'/api/v1/health/live',{signal:AbortSignal.timeout(3000)});await r.arrayBuffer();return {status:r.status,ms:performance.now()-start};}
  catch(e){return {status:e.name,code:e.cause?.code??e.code??null,ms:performance.now()-start};}
 }));active=null;report.phases.push({name:'fetch-default-dns-cold',...summary(rows),counters});}
function req(agent,lookup){return new Promise(resolve=>{const start=performance.now(),stages={};let finished=false;
 const finish=(status,code)=>{if(finished)return;finished=true;clearTimeout(timer);resolve({status,code,ms:+(performance.now()-start).toFixed(2),stages});};
 const r=https.request(origin+'/api/v1/health/live',{agent,lookup,headers:{Origin:origin}},response=>{
  stages.headers=+(performance.now()-start).toFixed(2);response.resume();response.once('end',()=>finish(response.statusCode));response.once('error',e=>finish('body-error',e.code));
 });
 const timer=setTimeout(()=>{finish('timeout');r.destroy();},3000);
 r.once('socket',s=>{stages.reused=!!r.reusedSocket;s.once('lookup',()=>{stages.dns=+(performance.now()-start).toFixed(2);});s.once('connect',()=>{stages.tcp=+(performance.now()-start).toFixed(2);});s.once('secureConnect',()=>{stages.tls=+(performance.now()-start).toFixed(2);});});
 r.once('error',e=>finish('error',e.code));r.end();
 });}
const fixed=address=>(name,options,callback)=>{const record={address,family:4};callback(null,options.all?[record]:address,4);};
try{
 await fetchPhase();await sleep(4500);
 for(const [name,lookup] of [['https-default-dns',undefined],['https-resolved-dns',fixed(ipv4)],['https-loopback-preserving-TLS-SNI',fixed('127.0.0.1')]]){
  const agent=new https.Agent({keepAlive:true,maxSockets:60,maxFreeSockets:60});
  try{const rows=await Promise.all(Array.from({length:60},()=>req(agent,lookup)));report.phases.push({name,...summary(rows)});}
  finally{agent.destroy();}await sleep(4500);
 }
}catch(e){report.stopped=e.code??e.name;process.exitCode=1;}
finally{report.finishedAt=new Date().toISOString();console.log(JSON.stringify(report));}
