'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{Readable}=require('node:stream');
const {boundedR2ReviewRead}=require('../backend/services/boundedR2ReviewRead');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const {performance}=require('node:perf_hooks');
function blockPastDeadline(){const end=performance.now()+25;while(performance.now()<end){}}
function adapter(get){return {headObject:async()=>({}),getObject:get};}
test('stalled request aborts and cannot return a successful result',async()=>{
 let signal;
 await assert.rejects(boundedR2ReviewRead(adapter(({abortSignal})=>{signal=abortSignal;return new Promise(()=>{});}),async r=>{await r.getObject({});return true;},10),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 assert.equal(signal.aborted,true);
});
test('stalled response body is destroyed at deadline',async()=>{
 const body=new Readable({read(){}});
 await assert.rejects(boundedR2ReviewRead(adapter(async()=>({Body:body})),async r=>{const q=await r.getObject({});for await(const chunk of q.Body){}return true;},10),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 assert.equal(body.destroyed,true);
});
test('late responses from cancellation-ignoring adapters are closed',async()=>{
 let resolve;const body=Readable.from(['synthetic']);
 await assert.rejects(boundedR2ReviewRead(adapter(()=>new Promise(r=>{resolve=r;})),r=>r.getObject({}),10),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 resolve({Body:body});await wait(5);assert.equal(body.destroyed,true);
});
test('one deadline covers repeated HEAD and GET rather than restarting per request',async()=>{
 let signal;
 const r2={headObject:async({abortSignal})=>{signal=abortSignal;await wait(8);return {};},getObject:async()=>new Promise(()=>{})};
 await assert.rejects(boundedR2ReviewRead(r2,async r=>{await r.headObject({});await r.getObject({});},12),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 assert.equal(signal.aborted,true);
});
test('successful work closes retained bodies and invalid metadata work closes unread bodies',async()=>{
 for(const fail of [false,true]){
  const body=Readable.from(['fixture']);
  const result=boundedR2ReviewRead(adapter(async()=>({Body:body})),async r=>{await r.getObject({});if(fail)throw Error('fixture mismatch');return true;});
  if(fail)await assert.rejects(result,/fixture mismatch/);else assert.equal(await result,true);
  assert.equal(body.destroyed,true);
 }
});
test('cleanup diagnostics are sanitized and cannot override failure with success',async()=>{
 const body={destroy(){throw Error('private adapter details');}};
 await assert.rejects(boundedR2ReviewRead(adapter(async()=>({Body:body})),async r=>{await r.getObject({});return true;}),e=>e.code==='R2_REVIEW_READ_UNAVAILABLE'&&!e.message.includes('private'));
});

test('event-loop delay cannot turn work completed after deadline into success',async()=>{
 await assert.rejects(boundedR2ReviewRead(adapter(async()=>({})),()=>{blockPastDeadline();return true;},5),{code:'R2_REVIEW_READ_UNAVAILABLE'});
});

test('late GET response is refused and destroyed even before timer callback runs',async()=>{
 const body=Readable.from(['synthetic']);let signal;
 await assert.rejects(boundedR2ReviewRead(adapter(async({abortSignal})=>{signal=abortSignal;blockPastDeadline();return {Body:body};}),async r=>{await r.getObject({});assert.fail('late response accepted');},5),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 assert.equal(body.destroyed,true);assert.equal(signal.aborted,true);
});

test('no additional adapter request starts after elapsed deadline',async()=>{
 let calls=0;
 await assert.rejects(boundedR2ReviewRead(adapter(async()=>{calls++;return {};}),async r=>{blockPastDeadline();await r.getObject({});},5),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 assert.equal(calls,0);
});
