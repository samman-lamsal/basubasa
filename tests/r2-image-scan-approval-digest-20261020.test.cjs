'use strict';
process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX=require('node:crypto').randomBytes(32).toString('hex'); // synthetic test-only key
const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {Readable} = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {verifyR2ImageReviewDigest} = require('../backend/services/r2ImageReviewDigest');
const ID='aa11aa11-1111-4111-8111-111111111111';
const OWNER='bb22bb22-2222-4222-8222-222222222222';
const MOD='cc33cc33-3333-4333-8333-333333333333';
const data=Buffer.alloc(64,11);
const digest=crypto.createHash('sha256').update(data).digest('hex');
const key=`avatars/${ID}.webp`;
const media={id:ID,object_key:key,owner_account_id:OWNER,storage_provider:'r2',status:'ready',deleted_at:null,
    mime_type:'image/webp',media_type:'image',purpose:'avatar',size_bytes:data.length,
    owner_status:'active',owner_deactivated_at:null,owner_deletion_requested_at:null,attached:true,public_delivery_status:'pending'};
const binding={kind:'images',key};
const okMeta={ContentLength:data.length,ContentType:'image/webp',ETag:'"fixed-etag"'};
function makeR2(changes={}){
    const calls=[];let heads=0;
    const r2={headObject:async args=>{calls.push(['HEAD',args]);heads++;
        if(changes.headThrow)throw new Error('network broken');
        if(changes.headAfter && heads===2)return {...okMeta,...changes.headAfter};
        return {...okMeta,...changes.head};},
    getObject:async args=>{calls.push(['GET',args]);
        if(changes.getThrow)throw new Error('transport unavailable');
        return {...okMeta,...changes.get,
            Body: changes.body || Readable.from([changes.bytes||data])};}};
    return {r2,calls};
}
test('exact moderated image digest survives conditional GET and both HEADs',async()=>{
    const {r2,calls}=makeR2();
    assert.equal(await verifyR2ImageReviewDigest({media,binding,expectedSha256:digest,r2}),true);
    assert.deepEqual(calls.map(c=>c[0]),['HEAD','GET','HEAD']);
    assert.equal(calls[1][1].ifMatch,'"fixed-etag"');
    const {abortSignal,...request}=calls[1][1];
    assert(abortSignal instanceof AbortSignal);
    assert.deepEqual(request,{kind:'images',key,ifMatch:'"fixed-etag"'});
});
test('reel thumbnail WebP in reels bucket has the same digest approval binding',async()=>{
    const thumb={...media,purpose:'reel',object_key:`reels/thumbnails/${ID}.webp`};
    const b={kind:'reels',key:thumb.object_key};
    const {r2,calls}=makeR2();
    assert.equal(await verifyR2ImageReviewDigest({media:thumb,binding:b,expectedSha256:digest,r2}),true);
    assert.equal(calls[1][1].kind,'reels');
});
test('same size, MIME, ETag and different bytes still deny approval',async()=>{
    const {r2}=makeR2({bytes:Buffer.alloc(data.length,55)});
    await assert.rejects(verifyR2ImageReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_IMAGE_DIGEST_MISMATCH'});
});
test('missing, malformed or incorrect scanned digest denies before R2 calls',async()=>{
    for(const bad of [null,'',digest.toUpperCase(),'z'.repeat(64),'a'.repeat(64)]){
        const {r2,calls}=makeR2();
        // A syntactically valid but incorrect digest requires GET and still fails.
        await assert.rejects(verifyR2ImageReviewDigest({media,binding,expectedSha256:bad,r2}),{code:'R2_IMAGE_DIGEST_MISMATCH'});
        if(bad!== 'a'.repeat(64))assert.equal(calls.length,0);
    }
});
test('changed ETag, MIME or content length refuses content approval',async()=>{
    for(const changes of [{head:{ContentLength:65}}, {get:{ETag:'"other"'}},
                           {headAfter:{ETag:'"changed"'}},{head:{ContentType:'image/png'}},
                           {get:{ContentRange:'bytes 0-63/64'}}]){
        const {r2}=makeR2(changes);
        await assert.rejects(verifyR2ImageReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_IMAGE_DIGEST_MISMATCH'});
    }
});
test('partial/oversized body rejects and does not accept a matching header',async()=>{
    for(const bytes of [data.subarray(0,data.length-1), Buffer.concat([data,Buffer.alloc(1)])]){
        const {r2}=makeR2({bytes});
        await assert.rejects(verifyR2ImageReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_IMAGE_DIGEST_MISMATCH'});
    }
});
test('R2 outages are unavailable, not approvals',async()=>{
    for(const changes of [{headThrow:true},{getThrow:true}]){
        const {r2}=makeR2(changes);
        await assert.rejects(verifyR2ImageReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_IMAGE_DIGEST_UNAVAILABLE'});
    }
});
test('mismatched binding, wrong type, or too-large image cannot start R2',async()=>{
    for(const sample of [
        {media:{...media,media_type:'video'}},{media:{...media,size_bytes:8_000_001}},
        {binding:{kind:'images',key:`avatars/${OWNER}.webp`}},
        {binding:{kind:'reels',key}}]){
        const {r2,calls}=makeR2();
        await assert.rejects(verifyR2ImageReviewDigest({media,binding,expectedSha256:digest,r2,...sample}),{code:'R2_IMAGE_DIGEST_MISMATCH'});
        assert.equal(calls.length,0);
    }
});
function routeFixture({status='approve',scanDigest=digest,replace=false,unavailable=false}={}){
    const routes={};const sqlCalls=[];
    const client={async query(sql){
        if(sql.startsWith('SET LOCAL '))return {};
        if(sql==='SET TRANSACTION ISOLATION LEVEL READ COMMITTED')return {};
        if(sql.includes('basubasa_media_review_authorize_v1'))return {rowCount:1,rows:[{result:{outcome:'ok',ownerAccountId:OWNER}}]};
      if(sql.includes('basubasa_media_review_live_v1'))return {rowCount:1,rows:[{live:true}]};
      if(sql.startsWith('SELECT owner_account_id'))return {rowCount:1,rows:[{owner_account_id:OWNER}]};
        if(sql.includes('FROM public.accounts'))return {rowCount:2,rows:[{id:OWNER},{id:MOD,role:'moderator',status:'active',auth_version:1,email_verified_at:new Date(),deactivated_at:null,deletion_requested_at:null}]};
        if(sql.includes('FROM public.sessions'))return {rowCount:1,rows:[{id:MOD}]};
        sqlCalls.push(sql);
        if(sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT')return {rowCount:0,rows:[]};
        if(sql.includes('FROM media_assets m'))return {rowCount:1,rows:[{...media}]};
        if(sql.includes('FROM media_safety_jobs j'))return {rowCount:1,rows:[{content_sha256:scanDigest}]};
        if(sql.includes('UPDATE media_assets'))return {rowCount:1,rows:[{public_delivery_approved_at:new Date()}]};
        if(sql.includes('INSERT INTO media_delivery_reviews'))return {rowCount:1,rows:[]};
        throw new Error(`unexpected SQL ${sql.slice(0,70)}`);
    },release(){}};
    const {r2,calls}=makeR2(replace?{bytes:Buffer.alloc(data.length,99)}:unavailable?{getThrow:true}:{});
    const fakeDeps={
      '../services/mediaReviewAuthorization':require('../backend/services/mediaReviewAuthorization'),
      '../services/mediaFlagOverride':require('../backend/services/mediaFlagOverride'),
      '../services/safeErrorLog':{logError(){}},'node:crypto':crypto,
      express:{Router:()=>({post(name,...args){routes[name]=args.at(-1);}})},
      '../db':{connect:async()=>client},
      '../services/storyReviewEligibility':{pendingStoryVideoSQL:'FALSE'},
      '../services/mutedRenditionReviewEligibility':{reviewableMutedRenditionSQL:'FALSE'},
      '../services/r2Storage':r2,
      '../services/r2ImageReviewDigest':{verifyR2ImageReviewDigest},
      '../services/r2VideoReviewDigest':require('../backend/services/r2VideoReviewDigest'),
      '../services/localMediaReviewIntegrity':async()=>{},
      '../services/reviewMediaStorageBinding':require('../backend/services/reviewMediaStorageBinding'),
      '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},
      '../services/independentMediaReview':()=>false
    };
    const source=fs.readFileSync(path.join(__dirname,'../backend/routes/mediaReview.js'),'utf8');
    vm.runInNewContext(source,{module:{exports:{}},require:n=>{assert(n in fakeDeps,`unexpected ${n}`);return fakeDeps[n]},
      console:{error(){}},Error,Date,process:{env:{BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW:'1'}}},{filename:'mediaReview.js'}); // TC63 policy flag
    const res={code:200,body:null,set(){return this},status(n){this.code=n;return this},json(b){this.body=b;return this}};
    const req={params:{mediaId:ID,decision:status},body:{},user:{id:MOD,sessionId:MOD,authVersion:1}};
    return {run:()=>routes['/:mediaId/:decision'](req,res),res,calls,sqlCalls};
}
test('actual moderator flow approves only when scanned digest matches actual bytes',async()=>{
    const f=routeFixture();await f.run();
    assert.equal(f.res.code,200);assert.equal(f.res.body.approved,true);
    assert.equal(f.sqlCalls.some(sql=>sql.includes('UPDATE media_assets')),true);
    assert.deepEqual(f.calls.map(([op])=>op),['HEAD','HEAD','GET','HEAD']);
});
test('same-size replacement blocks DB UPDATE, audit and COMMIT, rolls back',async()=>{
    const f=routeFixture({replace:true});await f.run();
    assert.equal(f.res.code,409);
    assert.equal(f.sqlCalls.some(sql=>sql.includes('UPDATE media_assets')),false);
    assert.equal(f.sqlCalls.some(sql=>sql.includes('INSERT INTO media_delivery_reviews')),false);
    assert.deepEqual(f.sqlCalls.slice(-1),['ROLLBACK']);
});
test('missing scanner digest blocks R2 GET, updates and approval',async()=>{
    const f=routeFixture({scanDigest:null});await f.run();
    assert.equal(f.res.code,409);
    assert.deepEqual(f.calls.map(([op])=>op),['HEAD']);
    assert.equal(f.sqlCalls.some(sql=>sql.includes('UPDATE media_assets')),false);
});
test('unavailable conditional GET returns 503 and never commits approval',async()=>{
    const f=routeFixture({unavailable:true});await f.run();
    assert.equal(f.res.code,503);
    assert(!f.sqlCalls.includes('COMMIT'));
});
test('public eligibility requires a stored digest for R2 image scans',()=>{
    const sql=fs.readFileSync(path.join(__dirname,'../backend/services/publicMediaAccess.js'),'utf8');
    assert.match(sql,/j\.result_summary->>'content_sha256'/);
});
