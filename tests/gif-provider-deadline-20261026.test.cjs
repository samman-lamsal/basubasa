'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{EventEmitter}=require('node:events');
test('actual GIF fetch has a total deadline independent of socket inactivity and clears it on failure',async()=>{
 const source=fs.readFileSync(require.resolve('../backend/routes/reels'),'utf8');
 const start=source.indexOf('function fetchKlipyJson('),end=source.indexOf('\nfunction publicKlipyCatalogGif(',start);
 assert(start>=0&&end>start);let deadline,cleared=0,destroyed=0;
 const request=new EventEmitter();request.setTimeout=ms=>assert.equal(ms,10000);
 request.destroy=error=>{destroyed++;request.emit('error',error);};
 const timer={unref(){}};
 const fetch=vm.runInNewContext('('+source.slice(start,end).trim()+')',{
  URL,process:{env:{KLIPY_API_KEY:'synthetic-only'}},
  https:{get(_url,_options,callback){queueMicrotask(()=>{const response=new EventEmitter();response.setEncoding=()=>{};
   callback(response);response.emit('data','{"result":'); /* never completes, no real socket */});return request;}},
  setTimeout(fn,ms){assert.equal(ms,10000);deadline=fn;return timer;},clearTimeout(t){assert.equal(t,timer);cleared++;}
 });
 const pending=fetch('trending');await Promise.resolve();deadline();
 await assert.rejects(pending,/deadline exceeded/);assert.equal(destroyed,1);assert.equal(cleared,1);
});
