'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createRequestTrace}=require('../backend/middleware/requestTrace');
test('correlation ignores attacker headers and emits only bounded non-sensitive completion fields once',()=>{
 const records=[],req={method:'GET',headers:{'x-request-id':'attacker-token'},url:'/secret?token=private',body:{secret:'never-log'}},res=new EventEmitter();
 res.statusCode=200;res.set=(name,value)=>{res[name]=value;};let next=0,t=100;
 createRequestTrace({emit:r=>records.push(r),now:()=>t})(req,res,()=>next++);
 assert.equal(next,1);assert.match(req.requestId,/^[0-9a-f-]{36}$/);assert.equal(res['X-Request-ID'],req.requestId);
 t=125;res.emit('finish');res.emit('close');assert.equal(records.length,1);
 assert.deepEqual(records[0],{event:'http.response',requestId:req.requestId,method:'GET',status:200,durationMs:25,aborted:false});
 assert(!JSON.stringify(records).includes('private'));assert(!JSON.stringify(records).includes('attacker'));
});
test('aborted response is recorded once; logging failure cannot affect routing or cleanup',()=>{
 const res=new EventEmitter();res.statusCode=503;res.set=()=>{};let attempts=0,next=0;
 createRequestTrace({emit:r=>{attempts++;assert.equal(r.aborted,true);throw Error('sink unavailable');}})({method:'UNKNOWN'},res,()=>next++);
 assert.doesNotThrow(()=>res.emit('close'));res.emit('finish');assert.equal(attempts,1);assert.equal(next,1);
});
test('actual app mounts tracing before API controls and exposes DB-independent liveness',async()=>{
 const events=[],app={set(){},disable(){},use(...x){events.push(['use',...x]);},get(...x){events.push(['get',...x]);}};
 const express=()=>app;express.json=()=>()=>{};const pass=()=>()=>{};
 require('../backend/app').createApp({pool:{query(){throw Error('Forbidden DB');}},express,helmet:pass,cors:pass,rateLimit:pass,
  environment:'test',loadRoute:name=>name==='storyReports'?{publicRouter(){},moderatorRouter(){}}:()=>{}});
 assert.equal(events[0][1],'/api');assert.equal(events[0][2],require('../backend/middleware/requestTrace'));
 const live=events.find(e=>e[0]==='get'&&e[1]==='/api/health/live');let body;
 live[2]({}, {json:r=>{body=r;}});assert.deepEqual(body,{success:true,service:'socialapp-api'});
});
