'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{Readable}=require('node:stream');
const {createReviewWorker}=require('../backend/services/retentionCleanupWorker_REVIEW_ONLY.cjs');
function fixture({expired=false,slowBegin=false,beginDenied=false}={}){
 const id=crypto.randomUUID(),bytes=Buffer.from('synthetic');let deletes=0,heads=0;const calls=[];
 const j={media_id:id,owner_id:crypto.randomUUID(),token:crypto.randomUUID(),operation_id:crypto.randomUUID(),state:'sealed',lease_until:new Date(Date.now()+(expired?-1000:60000)).toISOString(),bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bucket_kind:'images',object_key:`avatars/${id}.webp`,etag:'v'};
 const pool={async query(sql,args){calls.push({sql,args});if(sql.includes('_claim_'))return {rowCount:1,rows:[{result:j}]};if(sql.includes('_begin_')){if(slowBegin)await new Promise(r=>setTimeout(r,30));return {rowCount:1,rows:[{result:!beginDenied}]};}return {rowCount:1,rows:[{result:true}]};}};
 const storage={contract:'immutable-version-idempotent-delete-v1',async head(){heads++;return {versionId:'1',etag:'v',bytes:bytes.length};},async readVersion(){return Readable.from([bytes]);},async deleteVersion(){deletes++;return 'not_applied';}};
 return {run:()=>createReviewWorker({pool,storage,timeoutMs:slowBegin?5:1000}).runOne(id),calls,get deletes(){return deletes;},get heads(){return heads;}};
}
test('expired claim performs no storage inspection or deletion',async()=>{const f=fixture({expired:true});assert.equal(await f.run(),'uncertain');assert.equal(f.heads,0);assert.equal(f.deletes,0);});
test('timeout during final DB authorization prevents storage DELETE',async()=>{const f=fixture({slowBegin:true});assert.equal(await f.run(),'uncertain');assert.equal(f.deletes,0);assert.equal(f.calls.at(-1).args[2],'uncertain');});
test('denied hold or lease authorization prevents storage DELETE',async()=>{const f=fixture({beginDenied:true});assert.equal(await f.run(),'lease_or_hold_denied');assert.equal(f.deletes,0);});
test('definitive not-applied storage result is recorded without retrying operation',async()=>{const f=fixture();assert.equal(await f.run(),'not_applied');assert.equal(f.deletes,1);assert.equal(f.calls.at(-1).args[2],'not_applied');});
