'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const config=require('../backend/config/runtime');
test('default development config is immutable and binds loopback',()=>{
 const result=config.runtimeConfig();assert.deepEqual(result,{environment:'development',port:3000,host:'127.0.0.1'});
 assert.equal(Object.isFrozen(result),true);
});
test('valid deployment environments and port bounds',()=>{
 for(const environment of ['development','test','staging','production'])
  for(const port of ['1','3000','65535'])assert.equal(config.runtimeConfig({environment,port}).port,Number(port));
});
test('malformed ports including socket paths and empty values are rejected without echoing input',()=>{
 for(const port of ['',0,'0','65536','-1','1.5','3000x',' 3000','03','/private/socket','SYNTHETIC_SECRET',null]){
  assert.throws(()=>config.runtimeConfig({port}),e=>e.message==='Invalid PORT configuration');
 }
});
test('invalid or misspelled environment cannot silently alter security policy',()=>{
 for(const environment of ['',null,'Production','prod','SYNTHETIC_SECRET',{}])
  assert.throws(()=>config.runtimeConfig({environment}),e=>e.message==='Invalid NODE_ENV configuration');
});
function bootstrap(env){
 const calls=[];const module={exports:{}};
 const app={listen(port,host){calls.push(['listen',port,host]);return 'server';}};
 function requireMock(name){
  calls.push(name);
  if(name==='./app')return {createApp(options){calls.push(['create',options.environment]);return app;}};
  if(name==='dotenv')return {config(){calls.push('load-config');}};
  if(name==='./config/runtime')return config;
  if(name==='./services/runtimeSecurity')return require('../backend/services/runtimeSecurity');
  if(name==='./db')return {query(){assert.fail('database query');}};
  if(name==='./services/httpLifecycle')return {configureHttpLifecycle(server,options){assert.equal(server,'server');assert.equal(typeof options.closeResources,'function');}};
  throw Error('Unexpected import');
 }
 requireMock.main={};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/server.js'),'utf8'),
  {module,exports:module.exports,require:requireMock,process:{env,versions:{node:'24.22.3'}},console:{log(){}}});
 return {calls,start:module.exports.start};
}
test('invalid bootstrap configuration fails before database import or listening',()=>{
 const b=bootstrap({NODE_ENV:'production',PORT:'invalid'});
 assert.throws(()=>b.start(),/Invalid PORT/);
 assert.equal(b.calls.includes('./db'),false);assert.equal(b.calls.some(x=>Array.isArray(x)&&x[0]==='listen'),false);
});
test('explicit bootstrap passes validated environment and loopback port',()=>{
 const b=bootstrap({NODE_ENV:'production',PORT:'4000'});assert.equal(b.start(),'server');
 assert.deepEqual(b.calls.filter(Array.isArray),[['create','production'],['listen',4000,'127.0.0.1']]);
});
