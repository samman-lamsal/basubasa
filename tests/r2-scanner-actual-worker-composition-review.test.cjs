'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Readable}=require('node:stream');
const Module=require('node:module');
const path=require('node:path');
const fs=require('node:fs');
const {makeAttestedWorkerRead}=require('../review_proposals/r2ScannerWorkerComposition_REVIEW_ONLY.cjs');

const MEDIA='9a9a9a9a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER='8b8b8b8b-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const imageBytes=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBP'),Buffer.from('original')]);
const videoBytes=Buffer.concat([Buffer.alloc(4),Buffer.from('ftyp'),Buffer.alloc(30)]);
function media(kind='image'){
 return {id:MEDIA,owner_account_id:OWNER,purpose:kind==='image'?'avatar':'reel',
   object_key:kind==='image'?`avatars/${MEDIA}.webp`:`reels/videos/${MEDIA}.mp4`,
   storage_provider:'r2',status:'ready',deleted_at:null,account_status:'active',
   media_type:kind,mime_type:kind==='image'?'image/webp':'video/mp4',
   size_bytes:kind==='image'?imageBytes.length:videoBytes.length};
}
function attestedFixture(m,{replacement=false}={}) {
 const bytes=m.media_type==='image'?imageBytes:videoBytes;
 const digest=crypto.createHash('sha256').update(bytes).digest('hex');
 const etag='"original-etag"';
 const calls={role:0,receipt:0,head:0,get:0,moderate:0,completion:[]};
 const workerPool={connect:async()=>({query:async(sql,args)=>{
   if(sql==='BEGIN READ ONLY' || sql.startsWith('SET LOCAL ROLE') || sql==='COMMIT')return {rowCount:0};
   if(sql.includes('pg_catalog.pg_roles')){calls.role++;return {rowCount:1,rows:[{role:'basubasa_r2_scan_receipt_reader',login:'basubasa_r2_scan_receipt_login',read_only:'on',rolcanlogin:false,rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false}]};}
   calls.receipt++;assert.deepEqual(args,[MEDIA]);return {rowCount:1,rows:[{media_id:MEDIA,owner_account_id:OWNER,bucket_kind:m.media_type==='image'?'images':'reels',object_key:m.object_key,expected_bytes:bytes.length,expected_sha256:digest,content_type:m.mime_type,observed_etag:etag}]};
 },release:()=>{}})};
 const r2={headObject:async()=>{calls.head++;return {ContentLength:bytes.length,ContentType:m.mime_type,ETag:etag};},
   getObject:async(req)=>{calls.get++;assert.equal(req.ifMatch,etag);
     return {ContentLength:bytes.length,ContentType:m.mime_type,ETag:etag,
      Body:Readable.from([replacement?Buffer.alloc(bytes.length,255):bytes])};}};
 return {calls,readVerifiedR2Bytes:makeAttestedWorkerRead({workerPool,webPool:{},r2})};
}
function loadWorker(type,m,calls) {
 const filename=require.resolve(`../backend/services/${type==='image'?'mediaSafetyWorker':'mediaSafetyVideoWorker'}.js`);
 delete require.cache[filename];
 const lease='2026-10-18T08:00:00Z';
 const pool={query:async(sql,params)=>{
   // scannerChildSafetyBoundary.assertInstalled: catalog proof that both child-safety triggers are live.
   if(sql.includes('FROM pg_trigger t')){calls.boundary=(calls.boundary||0)+1;return {rowCount:1,rows:[{n:calls.boundaryN??2}]};}
   if(/^\s*WITH picked/.test(sql)){calls.claimed=(calls.claimed||0)+1;return {rowCount:1,rows:[{media_id:MEDIA,attempts:1,lease_expires_at:lease}]};}
   if(/^\s*UPDATE media_safety_jobs/.test(sql)){calls.completion.push({sql,params});return {rowCount:1,rows:[]};}
   if(sql.includes('FROM media_assets m') && sql.includes('JOIN accounts a'))return {rowCount:1,rows:[{...m}]};
   throw Error('Unexpected worker SQL '+sql.slice(0,100));
 }};
 const stubs={
  '../db':pool,
  './mediaSafetyLeaseRecovery':{recoverExpiredProcessingLeases:async()=>0},
  './openaiModeration':{moderateImageBuffer:async(input)=>{
    calls.moderate++;
    assert.ok(Buffer.isBuffer(input));
    return {decision:'candidate_clear',flagged:false,categories:{sexual:false},model:'mocked-moderation'};
  }},
  './storyReviewEligibility':{pendingStoryVideoSQL:'FALSE'},
  './mutedRenditionReviewEligibility':{preparedMutedRenditionSQL:'FALSE'},
  'node:fs/promises':{
    mkdtemp:async()=>'/tmp/synthetic-review-only',
    writeFile:async()=>{},
    readdir:async()=>['frame-001.jpg'],
    readFile:async()=>Buffer.from([0xff,0xd8,0xff,0x01]),
    rm:async()=>{},
  },
  'node:child_process':{execFile:(cmd,args,opts,cb)=>{
    cb(null,{stdout:cmd==='ffprobe'?JSON.stringify({format:{duration:2},streams:[{width:320,height:240}]}):''});
  }}
 };
 const orig=Module._load;
 Module._load=function(request,parent,isMain){
   if(parent && parent.filename===filename && Object.hasOwn(stubs,request))return stubs[request];
   return orig.call(this,request,parent,isMain);
 };
 try{return require(filename);}finally{Module._load=orig;delete require.cache[filename];}
}

test('image worker completes scan only with attested bytes from separate reader',async()=>{
 const m=media();const fx=attestedFixture(m);const worker=loadWorker('image',m,fx.calls);
 await worker.runOne({readVerifiedR2Bytes:fx.readVerifiedR2Bytes});
 assert.equal(fx.calls.moderate,1);assert.equal(fx.calls.receipt,1);assert.equal(fx.calls.head,2);
 assert.equal(fx.calls.get,1);assert.equal(fx.calls.completion.length,1);
 assert.match(fx.calls.completion[0].sql,/AND EXISTS/);
});
test('image worker default R2 path rejects without downloading or certifying',async()=>{
 const m=media();const fx=attestedFixture(m);const worker=loadWorker('image',m,fx.calls);
 await assert.rejects(worker.runOne(),/receipt boundary unavailable/);
 assert.equal(fx.calls.moderate,0);assert.equal(fx.calls.get,0);
 assert.equal(fx.calls.completion.length,1);
 assert.match(fx.calls.completion[0].sql,/last_error_code/);
});
test('image worker denies identical-size R2 byte substitution before moderation',async()=>{
 const m=media();const fx=attestedFixture(m,{replacement:true});const worker=loadWorker('image',m,fx.calls);
 await assert.rejects(worker.runOne({readVerifiedR2Bytes:fx.readVerifiedR2Bytes}),/not attested/);
 assert.equal(fx.calls.moderate,0);assert.equal(fx.calls.completion.length,1);
});
test('video worker completes frame analysis with SHA-attested private video bytes',async()=>{
 const m=media('video');const fx=attestedFixture(m);const worker=loadWorker('video',m,fx.calls);
 const finished=await worker.runOne({readVerifiedR2Bytes:fx.readVerifiedR2Bytes});

 assert.equal(finished,true);assert.equal(fx.calls.moderate,1);
 assert.equal(fx.calls.receipt,1);assert.equal(fx.calls.get,1);
 assert.equal(fx.calls.completion.length,1);
 assert.match(fx.calls.completion[0].sql,/AND EXISTS/);
});
test('video worker default R2 path rejects without inspecting bytes',async()=>{
 const m=media('video');const fx=attestedFixture(m);const worker=loadWorker('video',m,fx.calls);
 await assert.rejects(worker.runOne(),/receipt boundary unavailable/);
 assert.equal(fx.calls.moderate,0);assert.equal(fx.calls.get,0);
 assert.equal(fx.calls.completion.length,1);
});
test('video worker refuses substituted R2 bytes without scanning frames',async()=>{
 const m=media('video');const fx=attestedFixture(m,{replacement:true});const worker=loadWorker('video',m,fx.calls);
 await assert.rejects(worker.runOne({readVerifiedR2Bytes:fx.readVerifiedR2Bytes}),/not attested/);
 assert.equal(fx.calls.moderate,0);
 assert.equal(fx.calls.completion.length,1);
});
for(const type of ['image','video'])test(`${type} worker refuses to claim when child-safety enforcement is not installed`,async()=>{
 const m=media(type);const fx=attestedFixture(m);fx.calls.boundaryN=1;const worker=loadWorker(type,m,fx.calls);
 await assert.rejects(worker.runOne({readVerifiedR2Bytes:fx.readVerifiedR2Bytes}),e=>e.code==='SCANNER_CHILD_ENFORCEMENT_UNAVAILABLE');
 assert.equal(fx.calls.boundary,1);assert.equal(fx.calls.claimed||0,0);assert.equal(fx.calls.get,0);assert.equal(fx.calls.completion.length,0);
});
test('proposal does not enable any R2 worker or modify application bootstrap',()=>{
 const base=path.resolve(__dirname,'../backend/services');
 for(const name of ['mediaSafetyWorker.js','mediaSafetyVideoWorker.js']){
  const code=fs.readFileSync(path.join(base,name),'utf8');
  assert.doesNotMatch(code,/createSignedReadUrl|signedUrl|fetch\(/);
  assert.match(code,/R2ScannerReceiptBoundaryUnaccepted/);
  assert.match(code,/readVerifiedR2Bytes/);
 }
 const sql=fs.readFileSync(path.resolve(__dirname,'../review_proposals/20261018_r2_scan_receipt_role_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/NOLOGIN/);assert.match(sql,/GRANT SELECT \(/);
 assert.doesNotMatch(sql,/GRANT (?:INSERT|UPDATE|DELETE|ALL)/);
});
