import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { capacityHttp } from './capacity-http.mjs';
const origin=new URL(process.env.BIDHUB_QUEUE_ORIGIN??'http://127.0.0.1:8080');
if(origin.protocol!=='http:'||!['127.0.0.1','localhost'].includes(origin.hostname))throw new Error('Proxy queue smoke requires an isolated loopback stack');
const send=capacityHttp(origin.origin),report=[];
try{
 for(const count of [60,120]){
  await sleep(3000);
  const rows=await Promise.all(Array.from({length:count},()=>send('/api/v1/health/live')));
  const outcomes={};for(const r of rows)outcomes[r.status]=(outcomes[r.status]??0)+1;
  const times=rows.map(x=>x.ms).sort((a,b)=>a-b);
  report.push({count,outcomes,p95Ms:+times[Math.ceil(times.length*.95)-1].toFixed(2)});
  assert.equal(rows.filter(x=>x.status==='transport').length,0);
  if(count===60)assert.equal(outcomes[200],60);
  else assert.ok(outcomes[429]>0,'Excessive bursts must still be rejected');
 }
 console.log(JSON.stringify({scope:'loopback proxy queue and overload protection',report}));
}finally{send.close();}
