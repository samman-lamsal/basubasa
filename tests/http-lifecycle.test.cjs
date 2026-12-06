'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {configureHttpLifecycle}=require('../backend/services/httpLifecycle');
function fixture(cleanup=async()=>{}){
 const signals=new EventEmitter(),events=[];let callback,deadline;
 const server={close(cb){events.push('close');callback=cb;},closeIdleConnections(){events.push('idle');},
  closeAllConnections(){events.push('force');}};
 const lifecycle=configureHttpLifecycle(server,{signals,exit:code=>events.push(code),
  closeResources:async()=>{events.push('cleanup');await cleanup();},
  schedule(fn,ms){assert.equal(ms,30000);deadline=fn;return 'timer';},cancel(id){assert.equal(id,'timer');events.push('cancel');}});
 return {server,signals,events,lifecycle,drained:error=>callback(error),deadline:()=>deadline()};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('bounded transport settings do not start a server',()=>{
 const f=fixture();assert.equal(f.server.headersTimeout,60000);assert.equal(f.server.requestTimeout,300000);
 assert.equal(f.server.keepAliveTimeout,5000);assert.equal(f.server.maxRequestsPerSocket,1000);assert.deepEqual(f.events,[]);
});
test('drain precedes pool cleanup; repeated signals do not repeat cleanup',async()=>{
 const f=fixture();f.signals.emit('SIGTERM');f.signals.emit('SIGINT');
 assert.deepEqual(f.events,['close','idle']);assert.equal(f.lifecycle.isStopping(),true);
 f.drained();await flush();assert.deepEqual(f.events,['close','idle','cleanup','cancel',0]);
 assert.equal(f.signals.listenerCount('SIGTERM'),0);
});
test('deadline forces connection close and failure; late callbacks cannot report success',async()=>{
 const f=fixture();f.lifecycle.shutdown();f.deadline();f.drained();await flush();
 assert.deepEqual(f.events,['close','idle','force','cancel',1]);
});
test('cleanup rejection exits unsuccessfully without logging raw exception',async()=>{
 const f=fixture(async()=>{throw Error('SYNTHETIC_PRIVATE_VALUE');});f.lifecycle.shutdown();f.drained();await flush();
 assert.equal(f.events.at(-1),1);assert.equal(JSON.stringify(f.events).includes('SYNTHETIC'),false);
});
test('hung cleanup remains bounded by the shutdown deadline',async()=>{
 const f=fixture(()=>new Promise(()=>{}));f.lifecycle.shutdown();f.drained();await flush();f.deadline();
 assert.equal(f.events.at(-1),1);
});
test('server-close errors prevent misleading clean shutdown',()=>{
 const f=fixture();f.lifecycle.shutdown();f.drained(Error('synthetic'));
 assert.equal(f.events.at(-1),1);assert.equal(f.events.includes('cleanup'),false);
});
