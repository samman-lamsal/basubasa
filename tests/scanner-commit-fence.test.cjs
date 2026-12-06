'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {scannerTransaction}=require('../tools/integrated-evidence-review-20261029/public-media-lifecycle.cjs');
function client({failCommit=false,failWrite=false,failRollback=false}={}){
 const calls=[];
 const scanner={async query(sql){calls.push(sql);if(sql==='COMMIT'&&failCommit)throw Error('ACK_NOT_RECEIVED');if(sql==='WRITE'&&failWrite)throw Error('WRITE_FAILED');if(sql==='ROLLBACK'&&failRollback)throw Error('ROLLBACK_FAILED');},async end(){calls.push('DISCARD');}};
 return {scanner,calls};
}
test('confirmed claim commits once and leaves connection usable',async()=>{
 const {scanner,calls}=client();const v=await scannerTransaction(scanner,async()=>{await scanner.query('WRITE');return 'claimed';},()=>scanner.end());
 assert.equal(v,'claimed');assert.deepEqual(calls,['BEGIN','WRITE','COMMIT']);
});
test('failed write before COMMIT rolls back without retry',async()=>{
 const {scanner,calls}=client({failWrite:true});
 await assert.rejects(scannerTransaction(scanner,async()=>scanner.query('WRITE'),()=>scanner.end()),/WRITE_FAILED/);
 assert.deepEqual(calls,['BEGIN','WRITE','ROLLBACK']);
});
test('lost COMMIT acknowledgement closes connection without ROLLBACK or retry',async()=>{
 const {scanner,calls}=client({failCommit:true});
 await assert.rejects(scannerTransaction(scanner,async()=>scanner.query('WRITE'),()=>scanner.end()),{code:'SCANNER_COMMIT_OUTCOME_UNCERTAIN'});
 assert.deepEqual(calls,['BEGIN','WRITE','COMMIT','DISCARD']);
});
test('failed rollback discards connection and fails closed',async()=>{
 const {scanner,calls}=client({failWrite:true,failRollback:true});
 await assert.rejects(scannerTransaction(scanner,async()=>scanner.query('WRITE'),()=>scanner.end()),{code:'SCANNER_ROLLBACK_FAILED_CONNECTION_DISCARDED'});
 assert.deepEqual(calls,['BEGIN','WRITE','ROLLBACK','DISCARD']);
});

test('failed disposal after uncertain COMMIT refuses to claim rollback',async()=>{
 const {scanner,calls}=client({failCommit:true});
 await assert.rejects(scannerTransaction(scanner,async()=>scanner.query('WRITE'),async()=>{calls.push('DISCARD_FAILED');throw Error('DISCONNECT_FAILED');}),{code:'SCANNER_UNCERTAIN_COMMIT_DISPOSAL_FAILED'});
 assert.deepEqual(calls,['BEGIN','WRITE','COMMIT','DISCARD_FAILED']);
});
test('BEGIN failure does not issue a stray ROLLBACK',async()=>{
 const calls=[],scanner={async query(sql){calls.push(sql);throw Error('BEGIN_FAILED');}};
 await assert.rejects(scannerTransaction(scanner,async()=>{throw Error('UNREACHABLE');},async()=>{calls.push('DISCARD');}),/BEGIN_FAILED/);
 assert.deepEqual(calls,['BEGIN']);
});
