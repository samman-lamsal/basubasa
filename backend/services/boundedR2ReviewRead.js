"use strict";
const {performance}=require('node:perf_hooks');
const MAX_REVIEW_READ_MS=15000;
function unavailable(){const e=new Error('Review storage read unavailable');e.code='R2_REVIEW_READ_UNAVAILABLE';return e;}
// Only storage/digest work belongs in this callback: never database mutations.
// The abort signal reaches the SDK; late responses are also closed if a test
// adapter ignores cancellation. A timeout can never become approval success.
async function boundedR2ReviewRead(r2,work,timeoutMs=MAX_REVIEW_READ_MS){
 if(!r2||typeof r2.headObject!=='function'||typeof r2.getObject!=='function'||
    typeof work!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>MAX_REVIEW_READ_MS)throw unavailable();
 const controller=new AbortController(),bodies=new Set();let closed=false,timer;
 const expiresAt=performance.now()+timeoutMs;
 const assertWithinDeadline=()=>{if(closed||performance.now()>=expiresAt)throw unavailable();};
 const destroy=body=>{if(body&&typeof body.destroy==='function'&&!body.destroyed)body.destroy();};
 async function request(method,args){
  assertWithinDeadline();
  const response=await r2[method]({...args,abortSignal:controller.signal});
  if(method==='getObject'&&response?.Body){
   if(closed){try{destroy(response.Body);}catch{}throw unavailable();}
   bodies.add(response.Body);
  }
  assertWithinDeadline();return response;
 }
 const port=Object.freeze({headObject:a=>request('headObject',a),getObject:a=>request('getObject',a)});
 const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{
  closed=true;controller.abort();for(const body of bodies){try{destroy(body);}catch{}}
  reject(unavailable());
 },timeoutMs);});
 // Timers cannot interrupt synchronous work. Check monotonic elapsed time
 // as well, so a delayed timer callback cannot turn late work into success.
 try{return await Promise.race([Promise.resolve().then(()=>{assertWithinDeadline();return work(port);}).then(result=>{assertWithinDeadline();return result;}),deadline]);}
 finally{
  clearTimeout(timer);closed=true;controller.abort();let cleanupFailed=false;
  for(const body of bodies){try{destroy(body);}catch{cleanupFailed=true;}}
  if(cleanupFailed)throw unavailable();
 }
}
module.exports={boundedR2ReviewRead,MAX_REVIEW_READ_MS};
