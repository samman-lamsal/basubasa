"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {recoverExpiredProcessingLeases}=require("../services/mediaSafetyLeaseRecovery");

test("recovery filters exhausted expired processing leases and uses skip locked",async()=>{
 let sql,values;
 const db={query:async(q,v)=>{sql=q;values=v;return{rowCount:2};}};
 assert.equal(await recoverExpiredProcessingLeases(db,"video"),2);
 assert.deepEqual(values,["video",25]);
 assert.match(sql,/FOR UPDATE OF j SKIP LOCKED/i);
 assert.match(sql,/j\.attempts >= 3/);
 assert.match(sql,/j\.lease_expires_at < NOW\(\)/);
 assert.match(sql,/m\.media_type = \$1::varchar/);
 assert.match(sql,/status = 'review'/);
 assert.match(sql,/model_provider = NULL/);
 assert.match(sql,/model_version = NULL/);
 assert.match(sql,/result_summary = '\{\}'::jsonb/);
 assert.match(sql,/last_error_code = 'LeaseExpiredRetriesExhausted'/);
 assert.match(sql,/lease_expires_at = NULL/);
 assert.doesNotMatch(sql,/public_delivery_status|status = 'approved'/);
});
test("recovery is bounded",async()=>{
 let params;
 await recoverExpiredProcessingLeases({query:async(q,v)=>{params=v;return{rowCount:0}}},"image",10);
 assert.deepEqual(params,["image",10]);
});
test("invalid media categories and limits cannot query DB",async()=>{
 const db={query:()=>{throw Error("should not query")}};
 await assert.rejects(recoverExpiredProcessingLeases(db,"audio"),/Unsupported/);
 await assert.rejects(recoverExpiredProcessingLeases(db,"video",0),/batch size/);
 await assert.rejects(recoverExpiredProcessingLeases(db,"video",10000),/batch size/);
});
