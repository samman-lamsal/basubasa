"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ROOT=path.join(__dirname,'..');
const {createOnlyJournaledUpload,makeAttempt}=require('../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs');
const {makeJournal}=require('../review_proposals/r2UploadJournalDb_REVIEW_ONLY.cjs');
const SQL=fs.readFileSync(path.join(ROOT,'review_proposals/20261017_r2_upload_attempt_journal_REVIEW_ONLY.sql'),'utf8');
const ID='2aae8f43-83e3-4d81-9fcd-3b15ac7259c8';
const MEDIA='8f96d955-cc3e-4d86-b877-531bd279e09f';
const OWNER='fa3b790d-cc3d-4fd7-8fb8-f6d2ec2265e6';
const KEY=`posts/images/${MEDIA}.webp`;
function attempt(overrides={}) {return {attemptId:ID,mediaId:MEDIA,ownerAccountId:OWNER,kind:'images',key:KEY,filePath:'/scratch/private.webp',contentType:'image/webp',expectedBytes:47,expectedSha256:'f'.repeat(64),...overrides};}
function mock({putError,headError,wrongHead=false,markVerifiedError=false,reconcileError=false,markSendingError=false,reserveError=false,preexistingKey=false}={}) {
    const events=[];
    const rows=new Map();
    const keys=new Map(preexistingKey?[[`images:${KEY}`,'PRE-EXISTING']]:[]);
    const journal={
        async reserve(a) {
            events.push('journal:reserve');
            if(reserveError)throw Error('reserve-db-failed');
            if(keys.has(`${a.kind}:${a.key}`))throw Error('23505 duplicate key');
            rows.set(a.attemptId,{state:'reserved',...a});
            keys.set(`${a.kind}:${a.key}`,a.attemptId);
        },
        async markPossiblyWritten(id) {
            events.push('journal:sending');
            if(markSendingError) throw Error('start commit acknowledgment lost');
            assert.equal(rows.get(id).state,'reserved');rows.get(id).state='possibly_written';
        },
        async markVerified(id,tag,size) {
            events.push('journal:verified');
            if(markVerifiedError) throw Error('verify DB commit lost');
            assert.equal(rows.get(id).state,'possibly_written');
            assert.equal(size,rows.get(id).expectedBytes);
            rows.get(id).state='verified';rows.get(id).etag=tag;
        },
        async markNeedsReconciliation(id) {
            events.push('journal:reconcile');
            if(reconcileError) throw Error('journal DB unavailable');
            rows.get(id).state='reconcile_required';
        }
    };
    const r2={
        async uploadFile(args) {
            events.push('remote:put');
            assert.equal(args.kind,'images');
            assert.equal(args.key,KEY);
            if(putError)throw putError;
            return {provider:'r2',key:args.key,sizeBytes:47};
        },
        async headObject(args) {
            events.push('remote:head');
            if(headError)throw Error('head network unavailable');
            return {ContentLength:wrongHead?46:47,ETag:'"test-etag"'};
        }
    };
    return {journal,r2,events,rows,keys};
}
test('reservation and possibly-written commits both precede PUT',async()=>{
    const x=mock();
    const result=await createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()});
    assert.equal(result.state,'verified');
    assert.equal(result.requiresAttachmentTransaction,true);
    assert.deepEqual(x.events,['journal:reserve','journal:sending','remote:put','remote:head','journal:verified']);
    assert.equal(x.rows.get(ID).state,'verified');
});
test('failed reservation prevents all remote I/O',async()=>{
    const x=mock({reserveError:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),/reserve-db-failed/);
    assert.deepEqual(x.events,['journal:reserve']);
});
test('failed pre-PUT state commit prevents all remote I/O',async()=>{
    const x=mock({markSendingError:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),/commit acknowledgment lost/);
    assert.deepEqual(x.events,['journal:reserve','journal:sending']);
    assert.equal(x.rows.get(ID).state,'reserved');
});
test('existing journal key remains reserved without attempted PUT',async()=>{
    const x=mock({preexistingKey:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),/23505/);
    assert.deepEqual(x.events,['journal:reserve']);
    assert.equal(x.keys.get(`images:${KEY}`),'PRE-EXISTING');
});
test('ambiguous storage timeout enters permanent reconciliation, no retry or delete',async()=>{
    const x=mock({putError:new Error('socket reset after remote commit')});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.deepEqual(x.events,['journal:reserve','journal:sending','remote:put','journal:reconcile']);
    assert.equal(x.rows.get(ID).state,'reconcile_required');
});
test('412 collision is not treated as success and does not retry',async()=>{
    const collision=Object.assign(new Error('precondition failed'),{$metadata:{httpStatusCode:412}});
    const x=mock({putError:collision});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(x.events.filter(x=>x==='remote:put').length,1);
    assert.equal(x.rows.get(ID).state,'reconcile_required');
});
test('HEAD outage after successful PUT holds key for reconciliation',async()=>{
    const x=mock({headError:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.deepEqual(x.events.slice(-2),['remote:head','journal:reconcile']);
});
test('HEAD size mismatch never marks journal verified',async()=>{
    const x=mock({wrongHead:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(x.events.includes('journal:verified'),false);
    assert.equal(x.rows.get(ID).state,'reconcile_required');
});
test('ack loss after journal verification does not grant attachment or deletion',async()=>{
    const x=mock({markVerifiedError:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(x.rows.get(ID).state,'reconcile_required');
});
test('reconciliation DB failure never causes remote retry or delete',async()=>{
    const x=mock({putError:new Error('unknown'),reconcileError:true});
    await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt()}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(x.rows.get(ID).state,'possibly_written');
    assert.equal(x.events.filter(x=>x==='remote:put').length,1);
});
test('invalid key, sha, size and owner are refused before any DB or R2 access',async()=>{
    for (const bad of [{key:'../unsafe'},{expectedSha256:'abc'},{expectedBytes:0},{ownerAccountId:'x'},{filePath:''}]) {
        const x=mock();
        await assert.rejects(createOnlyJournaledUpload({journal:x.journal,r2:x.r2,attempt:attempt(bad)}),/Invalid durable upload intent/);
        assert.deepEqual(x.events,[]);
    }
});
test('journal SQL uniquely reserves keys and never cascades history',()=>{
    assert.match(SQL,/CONSTRAINT basubasa_r2_attempt_key_unique UNIQUE \(bucket_kind, object_key\)/);
    assert.match(SQL,/CREATE TRIGGER basubasa_r2_upload_attempt_guard_review_v1/);
    assert.match(SQL,/IF TG_OP = 'DELETE'/);
    assert.doesNotMatch(SQL,/ON DELETE CASCADE|\bGRANT\s+(?:ALL|DELETE|UPDATE)\b/i);
});
test('journal transition guard blocks forged initial evidence and backwards state changes',()=>{
    assert.match(SQL,/NEW\.state <> 'reserved'/);
    assert.match(SQL,/OLD\.state='reserved' AND NEW\.state IN \('possibly_written','reconcile_required'\)/);
    assert.match(SQL,/OLD\.state='possibly_written' AND NEW\.state IN \('verified','reconcile_required'\)/);
    assert.match(SQL,/OLD\.state='verified' AND NEW\.state IN \('attached','reconcile_required'\)/);
    assert.doesNotMatch(SQL,/OLD\.state='reconcile_required' AND NEW\.state/);
});
test('journal SQL requires size and ETag for observed verified/attached state',()=>{
    assert.match(SQL,/observed_etag IS NOT NULL/);
    assert.match(SQL,/observed_bytes = expected_bytes/);
});
test('DB adapter uses guarded transitions and only attaches inside caller transaction',async()=>{
    const calls=[];
    const states=['reserved','possibly_written','verified','reconcile_required','attached'];
    const db={async query(sql,params){calls.push({sql,params});return {rowCount:1,rows:[{attempt_id:ID,state:states[calls.length-1]}]};}};
    const j=makeJournal(db);
    await j.reserve(attempt());await j.markPossiblyWritten(ID);await j.markVerified(ID,'"etag"',47);
    await j.markNeedsReconciliation(ID);
    await j.confirmAttachedInTransaction(db,ID,MEDIA);
    assert.equal(calls.length,5);
    assert.match(calls[1].sql,/state='reserved'/);
    assert.match(calls[2].sql,/state='possibly_written'/);
    assert.match(calls[4].sql,/public\.media_assets/);
    assert.match(calls[4].sql,/m\.object_key=j\.object_key/);
});
test('DB adapter fails closed on unexpected zero-row transition',async()=>{
    const j=makeJournal({async query(){return {rowCount:0,rows:[]};}});
    await assert.rejects(j.markPossiblyWritten(ID),e=>e.code==='R2_UPLOAD_JOURNAL_STATE_CONFLICT');
});
test('new journal is deliberately not mounted in live routes',()=>{
    const service=fs.readFileSync(path.join(ROOT,'review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs'),'utf8');
    assert.doesNotMatch(service,/deleteObject|cleanupUnreferenced|DeleteObjectCommand/);
    for(const file of ['services/r2Storage.js','services/r2FirstMedia.js','services/r2Mirror.js','routes/media.js','routes/reels.js','routes/storyVideoUploads.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(ROOT,'backend',file),'utf8'),/r2CreateOnlyJournalUpload_REVIEW_ONLY|r2UploadJournalDb_REVIEW_ONLY/);
    }
});
test('attempt id generation does not recycle a fixed sample identifier',()=>{
    const a=makeAttempt({mediaId:MEDIA});const b=makeAttempt({mediaId:MEDIA});
    assert.match(a.attemptId,/^[a-f0-9-]{36}$/);assert.notEqual(a.attemptId,b.attemptId);
});
