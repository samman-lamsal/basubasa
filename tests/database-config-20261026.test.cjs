'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {databaseConfig}=require('../backend/config/database');
const env={DB_HOST:'/synthetic/private/socket',DB_NAME:'synthetic',DB_USER:'synthetic_runtime',DB_PASSWORD:'synthetic-test-value'};
test('pool has finite connection, idle and statement budgets with a hard connection cap',()=>{
 const c=databaseConfig(env);assert.equal(c.max,10);assert.equal(c.connectionTimeoutMillis,5000);
 assert.equal(c.idleTimeoutMillis,10000);assert.equal(c.statement_timeout,30000);
 assert.equal(c.host,env.DB_HOST);assert.equal(c.port,5432);
 assert.equal(databaseConfig({...env,DB_POOL_MAX:'2',DB_PORT:'55483'}).max,2);
});
test('missing explicit connection identity fails before any implicit main/default connection',()=>{
 for(const name of ['DB_HOST','DB_USER','DB_NAME'])for(const value of [undefined,'',' ',false,'bad\nvalue']){
  assert.throws(()=>databaseConfig({...env,[name]:value}),e=>e.message===`Explicit ${name} configuration required`);
 }
});
test('invalid, disabled or unbounded resource settings are rejected without leaking supplied values',()=>{
 for(const name of ['DB_PORT','DB_POOL_MAX','DB_CONNECTION_TIMEOUT_MS','DB_IDLE_TIMEOUT_MS','DB_STATEMENT_TIMEOUT_MS']){
  for(const value of ['0','-1','1.5','1e9','999999999999999999','synthetic-private-value',{},'']){
   assert.throws(()=>databaseConfig({...env,[name]:value}),e=>e.message===`Invalid ${name} configuration`);
  }
 }
});
test('actual db bootstrap uses bounded config and never logs the original pool error',()=>{
 let options,handler,connected=0;const logs=[];
 const safeLog=require('../backend/services/safeErrorLog');
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../backend/db'),'utf8'),{module,process:{env},require(name){
  if(name==='dotenv')return {config(){}};
  if(name==='pg')return {Pool:class {constructor(o){options=o;}on(event,fn){assert.equal(event,'error');handler=fn;}connect(){connected++;throw Error('Forbidden');}}};
  if(name==='./config/database')return {databaseConfig};
  if(name==='./services/safeErrorLog')return {logError:(event,error)=>logs.push(safeLog.record(event,[error]))};
  throw Error('Unexpected import');
 }});
 assert.equal(options.max,10);assert.equal(connected,0);
 handler(Object.assign(Error('synthetic-secret-error'),{code:'ECONNRESET',detail:'synthetic SQL'}));
 assert.deepEqual(logs,[{level:'error',event:'api.service',category:'ECONNRESET'}]);
});
