'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');
const ROOT = path.join(__dirname, '..');
const routeGate = require('../backend/services/r2AttestedImageRouteReview.js');
const {createWorkerBoundImageJournal}=require('../review_proposals/r2ImageJournalRoleBoundary_REVIEW_ONLY.cjs');
const MEDIA_ID='44c97b82-e38a-49f6-b390-7aee052f62aa';
const OWNER='db376fb9-e72c-4317-8bef-ef4031830156';
const ACCOUNT_TYPES=['normal','anonymous'];

function runMockRoute(purpose, {gate=false,cloudFirst=true,accountType='normal',ambiguous=false,plainReviewFailure=false,legacyError=false,dbError=false,mirrorError=false,receiptMutation=null,processedBytes=35}={}) {
    const calls=[];
    const handlers={};
    const expectedPurpose=purpose==='avatar'?'avatar':'post';
    const fakeMedia=(mediaId,key)=>({id:mediaId,owner_account_id:OWNER,storage_provider:'r2',object_key:key,media_type:'image',purpose:expectedPurpose,
        mime_type:'image/webp',size_bytes:'35',width:purpose==='avatar'?512:640,
        height:purpose==='avatar'?512:480,status:'ready',public_delivery_status:'pending',
        public_delivery_approved_at:null,created_at:new Date(0).toISOString()});
    const createSharp = () => ({
        async metadata(){return {format:'webp'};},
        rotate(){return this;},resize(){return this;},webp(){return this;},
        async toFile(){return {width:purpose==='avatar'?512:640,height:purpose==='avatar'?512:480};}
    });
    const multer=function(){return {single(){return (req,res,next)=>next();}}};
    multer.memoryStorage=()=>({});multer.MulterError=class MulterError extends Error{};
    const router={post(k,...v){handlers[k]=v.at(-1);},get(){},use(){}};
    const deps={
        '../services/safeErrorLog':{logError(){},logFailureSafely(){}},
        '../services/publicFailure':{imageUploadMessage:()=> 'Image upload failed'},
        'express':{Router:()=>router},'multer':multer,'sharp':createSharp,
        'crypto':{randomUUID:()=>MEDIA_ID},
        'fs/promises':{async mkdir(){calls.push('mkdir');},async stat(){return {size:processedBytes};},async unlink(){calls.push('unlink');}},
        'path':path,
        '../middleware/auth':()=>{},'../middleware/optionalAuth':()=>{},
        '../services/publicMediaAccess':{findPublicMedia:()=>{}},
        '../services/publicR2KeyBinding':require('../backend/services/publicR2KeyBinding.js'),
        '../services/publicR2HeadAttestation':require('../backend/services/publicR2HeadAttestation.js'),
        '../services/publicR2FinalEligibility':require('../backend/services/publicR2FinalEligibility.js'),
        '../services/verifiedPublicR2Image':require('../backend/services/verifiedPublicR2Image.js'),
        '../services/verifiedStoryMedia':{readVerifiedStoryRange(){assert.fail('no Story delivery in upload tests');}},
        '../services/reelAudioDeliveryHold':{deliveryHoldClause:''},
        '../services/privateR2Access':{},
        '../services/privateR2Range':{planPrivateRange:()=>{},InvalidMediaRange:Error},
        '../middleware/requireUnrestricted':()=>{},
        '../middleware/accountUploadLimiter':{limitAccountUpload:()=>()=>{}},
        '../db':{async query(query,args){calls.push('legacy-insert');if(dbError)throw Error('synthetic PostgreSQL error');return {rowCount:1,rows:[fakeMedia(args[0],args[2])]};}},
        '../services/r2Storage':{async uploadBuffer(){assert.fail('no real storage');},async deleteObject(){assert.fail('no physical deletion');}},
        '../services/r2Mirror':async()=>{calls.push('mirror');if(mirrorError)throw Error('post-commit mirror failure');},
        '../services/r2FirstMedia':{
            uploadVerified:async()=>{calls.push('legacy-upload');if(legacyError)throw Error('synthetic R2 timeout without special code');},
            cleanupUnreferenced:async()=>{calls.push('cleanup-deferred');}
        },
        '../services/mediaPublicUrl':({id})=>`/media/${id}`,
        '../services/r2Rollout':{shouldUseR2:()=>cloudFirst},
        '../services/imageSafetyLimits':require('../backend/services/imageSafetyLimits.js'),
        '../services/r2ImagePrivateReceiptReview':require('../backend/services/r2ImagePrivateReceiptReview.js'),
        '../services/r2ImageReviewCutoverBinding':{
            requireImageReviewCutover(){
                calls.push('review-assembly-verified');
                return {async attachPrivate(args){
                    calls.push('review-coordinator');
                    assert.equal(args.purpose,purpose==='avatar'?'avatar':'post_image');
                    assert.equal(args.principal.id,OWNER);
                    assert.equal(args.principal.accountType,accountType);
                    assert.equal(args.principal.sessionId,'00000000-0000-4000-8000-000000000001');
                    assert.equal(args.objectKey,`${purpose==='avatar'?'avatars':'posts/images'}/${MEDIA_ID}.webp`);
                    assert.equal(args.sizeBytes,35);
                    if(ambiguous){const e=Error('private R2 error');e.code='R2_UPLOAD_RECONCILIATION_REQUIRED';throw e;}
                    if(plainReviewFailure) throw Error('Commit acknowledgment not received');
                    const receipt={media:fakeMedia(MEDIA_ID,args.objectKey),deliveryApproved:false,physicalDeletionAuthorized:false};
                    if(receiptMutation)receiptMutation(receipt);
                    return require('../backend/services/r2ImagePrivateReceiptReview.js').confirmPrivateReceipt({
                        attached:receipt,mediaId:MEDIA_ID,ownerAccountId:OWNER,
                        objectKey:args.objectKey,purpose:args.purpose,bytes:35,
                        width:purpose==='avatar'?512:640,height:purpose==='avatar'?512:480
                    });
                }};
            }
        },
        '../services/r2AttestedImageRouteReview':{
            isEnabledFor:()=>gate,
            async reviewAttach(args){
                calls.push('review-coordinator');
                assert.equal(args.purpose,purpose==='avatar'?'avatar':'post_image');
                assert.equal(args.authenticatedAccountId,OWNER);
                assert.equal(args.authenticatedAccountType,accountType);
                assert.equal(args.objectKey,`${purpose==='avatar'?'avatars':'posts/images'}/${MEDIA_ID}.webp`);
                assert.equal(args.sizeBytes,35);
                if(ambiguous){const e=Error('private R2 error');e.code='R2_UPLOAD_RECONCILIATION_REQUIRED';throw e;}
                const receipt={media:fakeMedia(MEDIA_ID,args.objectKey),deliveryApproved:false,physicalDeletionAuthorized:false};
                if(receiptMutation)receiptMutation(receipt);
                return receipt;
            }
        }
    };
    const source=fs.readFileSync(path.join(ROOT,'backend/routes/media.js'),'utf8');
    const module={exports:{}};
    const requireMock=(name)=>{if(!(name in deps))throw Error('Unexpected import '+name);return deps[name];};
    const factory=vm.runInThisContext('(function(require,module,exports,process,console) {\n'+source+'\n})',{filename:'media-route-review.vm.js'});
    factory(requireMock,module,module.exports,{env:{NODE_ENV:'test',PUBLIC_BASE_URL:'https://basubasa.test'}},{
        warn:()=>{},error:()=>{}
    });
    const req={user:{id:OWNER,accountType,sessionId:'00000000-0000-4000-8000-000000000001'},file:{buffer:Buffer.from('fake image data')},path:`/${purpose}`};
    const res={statusCode:200,body:null,headers:{},set(k,v){this.headers[k]=v;return this;},status(s){this.statusCode=s;return this;},json(x){this.body=x;return this;}};
    return {req,res,calls,run:()=>handlers[`/${purpose==='avatar'?'avatar':'image'}`](req,res)};
}

const {MAX_SCANNABLE_IMAGE_BYTES} = require('../backend/services/imageSafetyLimits.js');
for (const purpose of ['image','avatar']) {
 for (const failure of ['dbError','mirrorError']) {
  test(`local ${purpose} retains authoritative bytes after ${failure}`,async()=>{
    const f=runMockRoute(purpose,{cloudFirst:false,[failure]:true});await f.run();
    assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'MEDIA_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.res.headers['Cache-Control'],'no-store');
    assert.equal(f.calls.filter(x=>x==='legacy-insert').length,1);
    assert.equal(f.calls.includes('unlink'),false);
    assert.equal(f.calls.includes('cleanup-deferred'),false);
  });
 }
}
test('image safety worker and both upload handlers share one processed-WebP ceiling',()=>{
  assert.equal(MAX_SCANNABLE_IMAGE_BYTES,8_000_000);
  const worker=fs.readFileSync(path.join(ROOT,'backend/services/mediaSafetyWorker.js'),'utf8');
  const route=fs.readFileSync(path.join(ROOT,'backend/routes/media.js'),'utf8');
  const attested=fs.readFileSync(path.join(ROOT,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
  for(const source of [worker,route,attested])assert.match(source,/MAX_SCANNABLE_IMAGE_BYTES/);
  assert.equal((route.match(/stats\.size > MAX_SCANNABLE_IMAGE_BYTES/g)||[]).length,2);
});
for (const cloudFirst of [false,true]) {
 for (const purpose of ['image','avatar']) {
  test(`processed ${purpose} over safety scan ceiling cannot reach storage or DB (${cloudFirst?'R2':'local'})`,async()=>{
    const f=runMockRoute(purpose,{cloudFirst,processedBytes:MAX_SCANNABLE_IMAGE_BYTES+1});
    f.res.set=function(k,v){this.headers??={};this.headers[k]=v;return this;};
    await f.run();
    assert.equal(f.res.statusCode,413);
    assert.equal(f.res.body.code,'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT');
    assert.equal(f.calls.includes('unlink'),true);
    for(const op of ['legacy-upload','legacy-insert','mirror','review-coordinator','cleanup-deferred'])
      assert.equal(f.calls.includes(op),false,`${op} should not run`);
  });
 }
}

test('route cutover source latch stays false even when environment flag is enabled',()=>{
    const previous=process.env.BASUBASA_ATTESTED_IMAGE_WRITERS;
    process.env.BASUBASA_ATTESTED_IMAGE_WRITERS='enabled';
    try {
        for(const accountType of ACCOUNT_TYPES){assert.equal(routeGate.isEnabledFor({cloudFirst:true,accountId:OWNER,accountType}),false);}
    }finally{
        if(previous===undefined)delete process.env.BASUBASA_ATTESTED_IMAGE_WRITERS;
        else process.env.BASUBASA_ATTESTED_IMAGE_WRITERS=previous;
    }
    assert.match(fs.readFileSync(path.join(ROOT,'backend/services/r2AttestedImageRouteReview.js'),'utf8'),/const RELEASE_APPROVED_IN_SOURCE = false;/);
});
test('existing cloud-first post image route is preserved with cutover disabled',async()=>{
    const f=runMockRoute('image');await f.run();assert.equal(f.res.statusCode,201);
    assert.deepEqual(f.calls.filter(x=>x.includes('upload')||x.includes('insert')||x.includes('coordinator')),['legacy-upload','legacy-insert']);
    assert.equal(f.res.body.media.reviewStatus,'pending');
});
test('existing cloud-first avatar route is preserved with cutover disabled',async()=>{
    const f=runMockRoute('avatar');await f.run();assert.equal(f.res.statusCode,201);
    assert.deepEqual(f.calls.filter(x=>x.includes('upload')||x.includes('insert')||x.includes('coordinator')),['legacy-upload','legacy-insert']);
    assert.equal(f.res.body.media.purpose,'avatar');
});
test('local legacy image does not contact R2 or the coordinator',async()=>{
    const f=runMockRoute('image',{cloudFirst:false});await f.run();assert.equal(f.res.statusCode,201);
    assert.equal(f.calls.includes('mirror'),true);assert.equal(f.calls.includes('legacy-upload'),false);
    assert.equal(f.calls.includes('review-coordinator'),false);
});
test('review test-only post branch never performs duplicate INSERT or legacy PUT',async()=>{
    const f=runMockRoute('image',{gate:true});await f.run();assert.equal(f.res.statusCode,201);
    assert.equal(f.calls.includes('review-coordinator'),true);
    assert.equal(f.calls.includes('legacy-insert'),false);assert.equal(f.calls.includes('legacy-upload'),false);
});
test('review test-only avatar branch never performs duplicate INSERT or legacy PUT',async()=>{
    const f=runMockRoute('avatar',{gate:true});await f.run();assert.equal(f.res.statusCode,201);
    assert.equal(f.calls.includes('review-coordinator'),true);
    assert.equal(f.calls.includes('legacy-insert'),false);assert.equal(f.calls.includes('legacy-upload'),false);
});
test('ambiguous review PUT returns safe 409 with no legacy INSERT or retry',async()=>{
    const f=runMockRoute('image',{gate:true,ambiguous:true});await f.run();assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.match(f.res.body.error,/do not retry/i);
    assert.equal(f.calls.includes('legacy-insert'),false);
    assert.equal(f.calls.includes('legacy-upload'),false);
    assert.equal(f.calls.includes('cleanup-deferred'),false); // journal owns reconciliation, no legacy cleanup
});
test('review avatar failure also refuses client retry and avoids second INSERT',async()=>{
    const f=runMockRoute('avatar',{gate:true,ambiguous:true});await f.run();assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.calls.includes('legacy-insert'),false);
    assert.equal(f.calls.includes('cleanup-deferred'),false);
});
for (const purpose of ['image','avatar']) {
    test('signed '+purpose+' unexpected commit uncertainty never calls legacy object cleanup',async()=>{
        const f=runMockRoute(purpose,{gate:true,plainReviewFailure:true});
        await f.run();
        assert.equal(f.res.statusCode,409);
        assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
        assert.equal(f.calls.includes('review-coordinator'),true);
        assert.equal(f.calls.includes('cleanup-deferred'),false);
        assert.equal(f.calls.includes('legacy-upload'),false);
        assert.equal(f.calls.includes('legacy-insert'),false);
    });
}
async function tempFile(callback){const d=await fsp.mkdtemp(path.join(os.tmpdir(),'basa-route-review-'));
    const p=path.join(d,'img.webp');const data=Buffer.from('test immutable webp bytes');
    await fsp.writeFile(p,data);try{return await callback(p,data);}finally{await fsp.rm(d,{recursive:true,force:true});}}
function mockWorkerBoundary(){
  const workerPool={async connect(){return {
    async query(sql){if(sql.includes('pg_catalog.pg_roles'))return {rowCount:1,rows:[
      {effective_role:'basubasa_r2_image_worker',superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false}
    ]};throw Error('Unexpected DB call');},release(){}
  };}};
  return createWorkerBoundImageJournal({workerPool,webPool:{connect:async()=>{throw Error('web pool used');}}});
}
function adapterArgs(p,data,overrides={}){return {workerBoundary:mockWorkerBoundary(),
    r2:{uploadBuffer(){},headObject(){},getObject(){}},authenticatedAccountId:OWNER,
    authenticatedAccountType:'normal',authenticatedAuthVersion:3,authenticatedSessionId:'00000000-0000-4000-8000-000000000001', purpose:'post_image',mediaId:MEDIA_ID,
    filePath:p,objectKey:`posts/images/${MEDIA_ID}.webp`,sizeBytes:data.length,width:640,height:480,...overrides};}
test('route adapter provides a SHA-256 hash of inspected source to coordinator',async()=>tempFile(async(p,data)=>{
    let invoked=0;
    const got=await routeGate.reviewAttach({...adapterArgs(p,data),coordinator:async a=>{
        invoked++;assert.equal(a.attempt.expectedSha256,crypto.createHash('sha256').update(data).digest('hex'));
        assert.equal(a.attempt.expectedBytes,data.length);
        assert.equal(a.attempt.ownerAccountId,OWNER);assert.equal(a.purpose,'post_image');
        assert.equal(a.attempt.key,`posts/images/${MEDIA_ID}.webp`);
        return {ok:true};}});
    assert.deepEqual(got,{ok:true});assert.equal(invoked,1);
}));
test('route adapter refuses image key substitution before reading source',async()=>tempFile(async(p,data)=>{
    await assert.rejects(routeGate.reviewAttach({...adapterArgs(p,data),objectKey:`avatars/${MEDIA_ID}.webp`,coordinator:()=>assert.fail('should not invoke')}),/object identity/);
}));
test('route adapter refuses anonymous avatar before journal, R2 or DB',async()=>tempFile(async(p,data)=>{
    await assert.rejects(routeGate.reviewAttach({...adapterArgs(p,data),purpose:'avatar',authenticatedAccountType:'anonymous',objectKey:`avatars/${MEDIA_ID}.webp`,coordinator:()=>assert.fail('should not invoke')}),/Invalid attested/);
}));
test('route adapter refuses changed file size before reservation',async()=>tempFile(async(p,data)=>{
    await assert.rejects(routeGate.reviewAttach({...adapterArgs(p,data),sizeBytes:data.length+1,coordinator:()=>assert.fail('should not invoke')}),/source changed/);
}));
test('route adapter refuses symlink upload source before reservation',async()=>tempFile(async(p,data)=>{
    const l=p+'.link';await fsp.symlink(p,l);
    await assert.rejects(routeGate.reviewAttach({...adapterArgs(l,data),coordinator:()=>assert.fail('should not invoke')}),e=>e.code==='ELOOP');
}));
test('route remains unmounted as new public endpoint and release gate is source-locked',()=>{
    const src=fs.readFileSync(path.join(ROOT,'backend/routes/media.js'),'utf8');
    assert.match(src,/attestedImageRoute\.isEnabledFor/g);
    assert.equal((src.match(/attestedImageRoute\.isEnabledFor/g)||[]).length,3);
    assert.equal((src.match(/media = await assembly\.attachPrivate/g)||[]).length,2);
    assert.doesNotMatch(src,/router\.post\(['"]\/attested/);
});


test('legacy post-image ambiguous SDK timeout becomes nonretryable 409',async()=>{
    const f=runMockRoute('image',{legacyError:true});await f.run();
    assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.match(f.res.body.error,/do not retry/i);
    assert.equal(f.calls.includes('legacy-insert'),false);
    assert.equal(f.calls.includes('cleanup-deferred'),true);
});
test('legacy avatar ambiguous SDK timeout becomes nonretryable 409',async()=>{
    const f=runMockRoute('avatar',{legacyError:true});await f.run();
    assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.calls.includes('legacy-insert'),false);
});
for (const purpose of ['image','avatar']) {
    test('R2 '+purpose+' upload followed by DB failure refuses client retry',async()=>{
        const f=runMockRoute(purpose,{dbError:true});await f.run();
        assert.equal(f.res.statusCode,409);
        assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
        assert.ok(f.calls.includes('legacy-upload'));
        assert.ok(f.calls.includes('cleanup-deferred'));
    });
}
// Current contract (media.js:347-358): an INSERT may commit before its acknowledgement is lost, so a
// failed local record attempt is an uncertain outcome: 409 reconciliation, never a retry-safe 400, and
// the possibly-referenced local file is not unlinked by HTTP.
test('local-only post-image SQL failure after the INSERT attempt requires reconciliation (409), not a retry-safe 400',async()=>{
    const f=runMockRoute('image',{cloudFirst:false,dbError:true});await f.run();
    assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'MEDIA_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.calls.includes('legacy-insert'),true);
    assert.equal(f.calls.includes('unlink'),false,'possibly-referenced local file is preserved');
    assert.equal(f.calls.includes('legacy-upload'),false);
    assert.equal(f.calls.includes('cleanup-deferred'),false);
});
test('Reel HTTP handler conservatively fences uncertain cloud errors',()=>{
    const reel=fs.readFileSync(path.join(ROOT,'backend/routes/reels.js'),'utf8');
    assert.match(reel,/cloudFirst && cloudUploadStarted && !filesCommitted/);
    assert.match(reel,/R2_UPLOAD_RECONCILIATION_REQUIRED/);
    assert.match(reel,/do not retry automatically/);
    assert.match(reel,/await cleanupUnreferenced/);
});

test('HTTP image handler refuses a committed-but-wrong owner receipt with 409, never 201',async()=>{
    const f=runMockRoute('image',{gate:true,receiptMutation:r=>{r.media.owner_account_id='9ef69f95-eabb-468e-8037-9df597f4ca02';}});
    await f.run();assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.calls.includes('legacy-insert'),false);
    assert.equal(f.calls.includes('legacy-upload'),false);
});
test('HTTP avatar handler refuses a false public approval receipt with 409',async()=>{
    const f=runMockRoute('avatar',{gate:true,receiptMutation:r=>{r.deliveryApproved=true;}});
    await f.run();assert.equal(f.res.statusCode,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.calls.includes('legacy-insert'),false);
});

test('reviewed coordinator rejects an unscannable image before opening the source or journal',async()=>{
    const args=adapterArgs('/file-that-does-not-exist.webp',Buffer.from('x'),{
        sizeBytes:MAX_SCANNABLE_IMAGE_BYTES+1
    });
    await assert.rejects(routeGate.reviewAttach({...args,coordinator:()=>assert.fail('must not run')}),/object identity/);
});
