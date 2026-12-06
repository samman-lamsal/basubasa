'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const vm=require('node:vm');
const adapter=require('../backend/services/r2AttestedStoryVideoRouteReview.js');
const rightsReviewTransaction=require('../backend/services/rightsReviewTransaction.js');
const OWNER='c61e8638-7562-4e75-b29f-a9a079b6ff74';
const MEDIA='391cb6f1-9d58-4af4-9e45-854c832a9d9a';
const ROOT=path.resolve(__dirname,'..');
function mkArgs(f, overrides={}) {return {
    pool:{query:()=>{},connect:()=>{}},
    journal:{confirmAttachedInTransaction:()=>{}},
    r2:{uploadBuffer:()=>{},headObject:()=>{},getObject:()=>{}},
    authenticatedAccountId:OWNER,authenticatedAccountType:'normal',mediaId:MEDIA,
    authenticatedSessionId:'00000000-0000-4000-8000-000000000001',authenticatedAuthVersion:2,
    outputPath:f.file,sizeBytes:f.bytes.length,
    processedProbe:{codec:'h264',width:720,height:1280,duration:8.5},
    durationMs:8500,
    coordinator:async a=>{f.calls.push(a);return {media:{id:a.attempt.mediaId},requiresApproval:true};},
    ...overrides
};}
async function fixture(fn){
    const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'basubasa-story-route-review-'));
    const file=path.join(dir,'final.mp4');const bytes=Buffer.alloc(501,0xc4);
    await fsp.writeFile(file,bytes);
    const f={dir,file,bytes,calls:[]};
    try{return await fn(f);}finally{await fsp.rm(dir,{recursive:true,force:true});}
}
function mockStoryUpload({gate=false,ambiguous=false,backendFailure=false,lateRevocation=false}={}){
    let accountReads=0;
    const calls=[];const captured={};
    const router={use(){},post(route,...args){captured[route]=args;}};
    const mockMulter=()=>({single:()=>()=>{}});
    mockMulter.diskStorage=()=>({});mockMulter.MulterError=class MulterError extends Error{};
    const fakeCrypto={randomUUID:()=>MEDIA};
    // Exercise the real transaction owner with synthetic authorization/DB dependencies.
    // These mocks are intentionally scoped to this test: they never touch PostgreSQL.
    const transactionModule={exports:{}};
    let signedReads=0;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT,'backend/services/accountWriterTransaction.js'),'utf8'),{
        module:transactionModule,
        require(name){
            if(name==='./commentV2AccountScopedGate')return async()=>{};
            if(name==='./accountScopedCoordination')return {
                normalizeAndOrderAccounts:ids=>[...new Set(ids)].sort()
            };
            if(name==='./accessTokenPolicy')return {
                isUuid:value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
            };
            if(name==='./readCapability')return {signedRead:async(_client,{user,operation})=>{
                assert.equal(operation,'account');
                assert.equal(user.id,OWNER);
                signedReads++;
                calls.push('session-revalidate');
                return {outcome:'ok',account:{auth_version:2,account_type:'normal',email_verified_at:'verified',status:'active'}};
            }};
            throw Error('Unexpected account transaction import '+name);
        }
    });
    const processDouble={env:{NODE_ENV:'test',BASUBASA_STORIES_ENABLED:'1',BASUBASA_STORY_MEDIA_REVIEW_ENABLED:'1',BASUBASA_STORY_VIDEO_UPLOAD_ENABLED:'1'}};
    const fsDouble={async mkdir(){calls.push('mkdir');},async stat(){return {size:501};},async unlink(){calls.push('unlink');}};
    const pgClient={
        async query(sql){
            if(sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT'||sql.startsWith('SET LOCAL')){
                calls.push(sql);return {};
            }
            if(sql.includes('FOR NO KEY UPDATE')){
                calls.push('account-lock');return {rowCount:1,rows:[{id:OWNER}]};
            }
            if(sql.includes('basubasa_lock_session_for_share')){
                calls.push('session-lock');return {rowCount:1,rows:[{id:'00000000-0000-4000-8000-000000000001'}]};
            }
            if(sql.includes('FROM public.accounts')){
                accountReads++;
                if(lateRevocation && accountReads===2)return {rowCount:0,rows:[]};
                return {rowCount:1,rows:[{id:OWNER}]};
            }
            if(sql.includes('COUNT(*)::int'))return {rowCount:1,rows:[{n:0}]};
            if(sql.includes('INSERT INTO public.media_assets')){calls.push('legacy-media-insert');return {rowCount:1};}
            if(sql.includes('INSERT INTO public.story_video_uploads')){calls.push('legacy-duration-insert');return {rowCount:1};}
            if(sql.includes('UPDATE public.story_video_upload_intents')){calls.push('legacy-intent-commit');return {rowCount:1,rows:[{media_id:MEDIA}]};}
            throw Error('Unexpected client SQL '+sql);
        },release(){calls.push('release');}
    };
    const pool={connect:async()=>pgClient,async query(sql){
        if(sql.includes('INSERT INTO public.story_video_upload_intents')){calls.push('legacy-intent-reserve');return {rowCount:1};}
        if(sql.includes('UPDATE public.story_video_upload_intents')){
            calls.push('legacy-intent-reconcile');
            await new Promise(resolve=>setImmediate(resolve));
            calls.push('legacy-intent-reconcile-committed');
            return {rowCount:1};
        }
        throw Error('Unexpected pool SQL '+sql);
    }};
    const r2={uploadBuffer(){calls.push('STORAGE-CALL');},headObject(){calls.push('HEAD-CALL');}};
    const deps={
      '../services/safeErrorLog':{logError(){}},
      'express':{Router:()=>router},'multer':mockMulter,'node:crypto':fakeCrypto,
      'node:path':path,'node:fs/promises':fsDouble,
      'node:child_process':{execFile(){}},
      'node:util':{promisify:()=>async(program)=>program==='ffprobe'
        ? {stdout:JSON.stringify({streams:[{codec_type:'video',codec_name:'h264',width:720,height:1280}],format:{duration:'8.5'}})}
        : {stdout:''}},
      '../db':pool,
      '../services/accountWriterTransaction':transactionModule.exports,
      '../services/rightsReviewTransaction':rightsReviewTransaction,
      '../middleware/auth':()=>{},
      '../middleware/requireUnrestricted':()=>{},
      '../middleware/accountUploadLimiter':{limitAccountUpload:()=>()=>{}},
      '../services/r2FirstMedia':{
        uploadVerified:async()=>{calls.push('legacy-upload');if(backendFailure)throw Error('synthetic R2 refusal');return {sizeBytes:501};},
        cleanupUnreferenced:async()=>{calls.push('deferred-cleanup');await new Promise(resolve=>setImmediate(resolve));calls.push('deferred-cleanup-completed');}
      },
      '../services/r2Storage':r2,
      '../services/r2VideoHttpWorkerPortReview':{
        requireSignedVideoWorker(){
          calls.push('video-worker-accepted');
          return {async attachStory(args){
            calls.push('review-coordinator');
            assert.deepEqual(args.principal,{id:OWNER,accountType:'normal',
              sessionId:'00000000-0000-4000-8000-000000000001',authVersion:2});
            assert.equal(args.mediaId,MEDIA);assert.equal(args.sizeBytes,501);
            assert.deepEqual(args.processedProbe,{duration:8.5,width:720,height:1280,codec:'h264'});
            assert.equal(args.durationMs,8500);
            assert.ok(!('pool' in args) && !('journal' in args) && !('r2' in args));
            if(ambiguous){const err=Error('ack lost');err.code='R2_UPLOAD_RECONCILIATION_REQUIRED';throw err;}
            return {media:{id:MEDIA},deliveryApproved:false,physicalDeletionAuthorized:false};
          }};
        }
      },
      '../services/safeErrorLog':{logError(){}},
      '../services/r2AttestedStoryVideoRouteReview':{
        isEnabledFor({cloudFirst,accountId,accountType}){
            calls.push('review-gate');assert.equal(cloudFirst,true);
            assert.equal(accountId,OWNER);assert.equal(accountType,'normal');return gate;
        },
        async reviewAttach(args){
          calls.push('review-coordinator');
          assert.equal(args.pool,pool);assert.equal(args.r2,r2);
          assert.equal(args.authenticatedAccountId,OWNER);
          assert.equal(args.authenticatedAccountType,'normal');
          assert.equal(args.authenticatedSessionId,'00000000-0000-4000-8000-000000000001');
          assert.equal(args.authenticatedAuthVersion,2);
          assert.equal(args.mediaId,MEDIA);assert.equal(args.sizeBytes,501);
          assert.deepEqual(args.processedProbe,{duration:8.5,width:720,height:1280,codec:'h264'});
          assert.equal(args.durationMs,8500);
          if(ambiguous){const err=Error('ack lost');err.code='R2_UPLOAD_RECONCILIATION_REQUIRED';throw err;}
          return {media:{id:MEDIA},deliveryApproved:false,physicalDeletionAuthorized:false};
        }
      }
    };
    const source=fs.readFileSync(path.join(ROOT,'backend/routes/storyVideoUploads.js'),'utf8');
    const mod={exports:{}};
    const compiler=vm.runInThisContext('(function(require,module,exports,process,console){\n'+source+'\n})',{filename:'story-route-review.vm.js'});
    compiler(name=>{if(!(name in deps))throw Error('Missing mocked import '+name);return deps[name];},mod,mod.exports,processDouble,{warn(){},error(){}});
    const req={user:{id:OWNER,accountType:'normal',sessionId:'00000000-0000-4000-8000-000000000001',authVersion:2},body:{},file:{path:'/synthetic/raw.mp4'},storyProcessorAcquired:true};
    const res={code:200,body:null,status(code){this.code=code;return this;},json(v){this.body=v;calls.push('HTTP-'+this.code);return this;}};
    const handler=captured['/upload'].at(-1);
    return {calls,res,req,run:()=>handler(req,res)};
}

test('hard-coded Story video writer latch remains CLOSED despite environment flag',()=>{
    const old=process.env.BASUBASA_ATTESTED_STORY_VIDEO_WRITERS;
    try{process.env.BASUBASA_ATTESTED_STORY_VIDEO_WRITERS='enabled';
        assert.equal(adapter.isEnabledFor({cloudFirst:true,accountId:OWNER,accountType:'normal'}),false);
        assert.equal(adapter.isEnabledFor({cloudFirst:true,accountId:OWNER,accountType:'anonymous'}),false);
        assert.equal(adapter.isEnabledFor({cloudFirst:false,accountId:OWNER,accountType:'normal'}),false);
    }finally{if(old===undefined)delete process.env.BASUBASA_ATTESTED_STORY_VIDEO_WRITERS;
        else process.env.BASUBASA_ATTESTED_STORY_VIDEO_WRITERS=old;}
    const source=fs.readFileSync(path.join(ROOT,'backend/services/r2AttestedStoryVideoRouteReview.js'),'utf8');
    assert.match(source,/const RELEASE_APPROVED_IN_SOURCE = false/);
});
test('valid server-derived MP4 metadata binds SHA size and two-journal coordinator',()=>fixture(async f=>{
    const ret=await adapter.reviewAttach(mkArgs(f));
    assert.equal(ret.media.id,MEDIA);assert.equal(f.calls.length,1);
    const got=f.calls[0];assert.equal(got.attempt.attemptId.length,36);
    assert.equal(got.attempt.kind,'reels');assert.equal(got.attempt.key,`reels/videos/${MEDIA}.mp4`);
    assert.equal(got.attempt.contentType,'video/mp4');assert.equal(got.attempt.ownerAccountId,OWNER);
    assert.equal(got.attempt.expectedBytes,f.bytes.length);
    assert.equal(got.attempt.expectedSha256,crypto.createHash('sha256').update(f.bytes).digest('hex'));
    assert.deepEqual(got.processedMetadata,{width:720,height:1280,durationMs:8500,
        codec:'h264',bytes:f.bytes.length,sha256:got.attempt.expectedSha256});
}));
test('anonymous accounts and spoofed media/owner identity refuse before coordination',()=>fixture(async f=>{
    for(const opts of [{authenticatedAccountType:'anonymous'},{authenticatedAccountId:'spoof'},
      {mediaId:'incorrect-id'},{authenticatedAccountType:'system'}]){
        await assert.rejects(adapter.reviewAttach(mkArgs(f,opts)),e=>e.code==='R2_STORY_VIDEO_ROUTE_INVALID');
        assert.equal(f.calls.length,0);
    }
}));
test('invalid codec dimensions duration and mismatched probe rejected early',()=>fixture(async f=>{
    for(const opts of [{processedProbe:{codec:'hevc',width:720,height:1280,duration:8.5}},
      {processedProbe:{codec:'h264',width:1280,height:720,duration:8.5}},
      {processedProbe:{codec:'h264',width:720,height:1280,duration:8.4}},
      {durationMs:30001},{durationMs:0},
      {processedProbe:{codec:'h264',width:720,height:1280,duration:NaN}}]){
        await assert.rejects(adapter.reviewAttach(mkArgs(f,opts)),e=>e.code==='R2_STORY_VIDEO_ROUTE_INVALID');
        assert.equal(f.calls.length,0);
    }
}));
test('missing DB journal and R2 dependencies refuse before coordination',()=>fixture(async f=>{
    for(const opts of [{pool:{}},{r2:{}},{journal:{}},{pool:null}]){
        await assert.rejects(adapter.reviewAttach(mkArgs(f,opts)),e=>e.code==='R2_STORY_VIDEO_ROUTE_INVALID');
        assert.equal(f.calls.length,0);
    }
}));
test('mismatched file size never claims a journal key',()=>fixture(async f=>{
    await assert.rejects(adapter.reviewAttach(mkArgs(f,{sizeBytes:f.bytes.length+3})),e=>e.code==='R2_STORY_VIDEO_ROUTE_INVALID');
    assert.equal(f.calls.length,0);
}));
test('symlink final MP4 is refused before R2 and journal',()=>fixture(async f=>{
    const link=path.join(f.dir,'bad.mp4');await fsp.symlink(f.file,link);
    await assert.rejects(adapter.reviewAttach(mkArgs(f,{outputPath:link})),e=>e.code==='ELOOP');
    assert.equal(f.calls.length,0);
}));
test('oversized or unreasonably small files refuse before IO',()=>fixture(async f=>{
    for(const n of [20,25*1024*1024]){
      await assert.rejects(adapter.reviewAttach(mkArgs(f,{sizeBytes:n})),e=>e.code==='R2_STORY_VIDEO_ROUTE_INVALID');
      assert.equal(f.calls.length,0);
    }
}));
test('coordinator uncertain error propagates unchanged without automatic retry',()=>fixture(async f=>{
    const e=Error('R2 ack lost');e.code='R2_UPLOAD_RECONCILIATION_REQUIRED';
    await assert.rejects(adapter.reviewAttach(mkArgs(f,{coordinator:async()=>{f.calls.push('attempt');throw e;}})),x=>x===e);
    assert.deepEqual(f.calls,['attempt']);
}));
test('legacy Story upload preserved when release gate closed',async()=>{
    const f=mockStoryUpload();await f.run();assert.equal(f.res.code,201);
    assert.ok(f.calls.includes('legacy-upload'));assert.ok(f.calls.includes('legacy-media-insert'));
    assert.ok(f.calls.includes('legacy-duration-insert'));
    assert.ok(f.calls.includes('legacy-intent-commit'));
    assert.ok(f.calls.includes('account-lock'));
    assert.ok(f.calls.includes('session-lock'));
    assert.equal(f.calls.filter(x=>x==='session-revalidate').length,2);
    assert.ok(!f.calls.includes('review-coordinator'));
});
test('review-only test-injected gate returns 201 and skips legacy PUT/INSERT',async()=>{
    const f=mockStoryUpload({gate:true});await f.run();assert.equal(f.res.code,201);
    assert.equal(f.res.body.media.requiresApproval,true);
    assert.ok(f.calls.includes('review-coordinator'));
    for(const c of ['legacy-upload','legacy-intent-reserve','legacy-media-insert',
      'legacy-duration-insert','legacy-intent-commit','deferred-cleanup'])assert.ok(!f.calls.includes(c),c);
});
test('ambiguous reviewed PUT produces 409 do-not-retry with no legacy fallback',async()=>{
    const f=mockStoryUpload({gate:true,ambiguous:true});await f.run();
    assert.equal(f.res.code,409);assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.match(f.res.body.error,/do not retry/i);
    assert.ok(!f.calls.includes('legacy-upload'));assert.ok(!f.calls.includes('legacy-media-insert'));
    assert.ok(!f.calls.includes('deferred-cleanup'));
});
test('failed legacy upload refuses client retry and uses only fenced deferred cleanup',async()=>{
    const f=mockStoryUpload({backendFailure:true});await f.run();assert.equal(f.res.code,409);
    assert.equal(f.res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.match(f.res.body.error,/do not retry/i);
    assert.ok(!f.calls.includes('legacy-media-insert'));
    assert.ok(!f.calls.includes('deferred-cleanup')); // uploaded=false; unknown PUT leaves intent.
    assert.ok(f.calls.includes('legacy-intent-reconcile'));
});
test('post-upload account revocation settles intent and defers cleanup before HTTP 429',async()=>{
    const f=mockStoryUpload({lateRevocation:true});await f.run();
    assert.equal(f.res.code,429);
    const response=f.calls.indexOf('HTTP-429');
    assert.ok(response>0);
    assert.ok(f.calls.indexOf('legacy-intent-reconcile-committed')<response);
    assert.ok(f.calls.indexOf('deferred-cleanup-completed')<response);
    assert.ok(!f.calls.includes('legacy-media-insert'));
    assert.equal(f.calls.filter(x=>x==='legacy-intent-reconcile').length,1);
});
test('failed R2 upload records completed reconciliation before HTTP 409',async()=>{
    const f=mockStoryUpload({backendFailure:true});await f.run();
    assert.equal(f.res.code,409);
    assert.ok(f.calls.indexOf('legacy-intent-reconcile-committed')<f.calls.indexOf('HTTP-409'));
    assert.ok(!f.calls.includes('deferred-cleanup'));
    assert.ok(!f.calls.includes('legacy-media-insert'));
});
test('no extra public routes, source gate is invoked only before legacy upload',()=>{
    const source=fs.readFileSync(path.join(ROOT,'backend/routes/storyVideoUploads.js'),'utf8');
    assert.match(source,/attestedStoryVideoRoute\.isEnabledFor/);
    assert.match(source,/videoWorker\.attachStory/);
    assert.match(source,/requireSignedVideoWorker\(req\)/);
    assert.ok(source.indexOf('attestedStoryVideoRoute.isEnabledFor') < source.indexOf('await uploadVerified('));
    assert.doesNotMatch(source,/router\.post\(['"]\/attested/);
    const coordinator=fs.readFileSync(path.join(ROOT,'review_proposals/r2AttestedStoryVideoCompatibility_REVIEW_ONLY.cjs'),'utf8');
    assert.doesNotMatch(coordinator,/\.(?:deleteObject|cleanupUnreferenced)\s*\(/);
});
