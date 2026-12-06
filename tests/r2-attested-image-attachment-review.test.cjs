'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fsp=require('node:fs/promises');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {createAttestedImageMedia}=require('../review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs');
const ROOT=path.join(__dirname,'..');
const MEDIA='8f96d955-cc3e-4d86-b877-531bd279e09f';
const ID='2aae8f43-83e3-4d81-9fcd-3b15ac7259c8';
const OWNER='fa3b790d-cc3d-4fd7-8fb8-f6d2ec2265e6';
async function fixture(fn){const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'basubasa-img-attach-'));const file=path.join(dir,'test.webp');const bytes=Buffer.from('fixture attested R2 image bytes 20261017');await fsp.writeFile(file,bytes,{mode:0o600});try{return await fn({file,bytes});}finally{await fsp.rm(dir,{recursive:true,force:true});}}
function make({file,bytes},purpose='post_image',changes={}){const attempt={attemptId:ID,mediaId:MEDIA,ownerAccountId:OWNER,kind:'images',key:purpose==='avatar'?`avatars/${MEDIA}.webp`:`posts/images/${MEDIA}.webp`,filePath:file,contentType:'image/webp',expectedBytes:bytes.length,expectedSha256:crypto.createHash('sha256').update(bytes).digest('hex')};return {authenticatedAccountId:OWNER,authenticatedAccountType:'normal',authenticatedAuthVersion:3,authenticatedSessionId:'00000000-0000-4000-8000-000000000001',purpose,width:purpose==='avatar'?512:640,height:purpose==='avatar'?512:480,attempt,...changes};}
function env(options={}){const calls=[];let state='none';let client;
  const journal={async reserve(){calls.push('reserve');state='reserved';},async markPossiblyWritten(){calls.push('sending');state='possibly_written';},async markVerified(){calls.push('verified');state='verified';},async markNeedsReconciliation(){calls.push('reconcile');state='reconcile_required';},async confirmAttachedInTransaction(c,id,mediaId){assert.equal(c,client);assert.equal(id,ID);assert.equal(mediaId,MEDIA);calls.push('attach');if(options.attachErr)throw Error('attachment blocked');if(options.attachMismatch)return {attempt_id:ID,state:'verified'};state='attached';return {attempt_id:ID,state:'attached'};}};
  const r2={async uploadBuffer({kind,key,buffer}){calls.push('PUT');assert.equal(kind,'images');assert.ok(key.endsWith('.webp'));assert.ok(Buffer.isBuffer(buffer));if(options.putErr)throw Error('remote write ambiguous');return {provider:'r2',key};},async headObject(){calls.push('HEAD');return {ContentLength:options.expectedBytes,ContentType:'image/webp',ETag:options.finalHeadChanged&&calls.filter(x=>x==='HEAD').length===3?'"changed"':'"mock-etag"'};},async getObject({kind,key,ifMatch}){calls.push('GET');assert.equal(kind,'images');assert.equal(ifMatch,'"mock-etag"');return {ContentLength:options.expectedBytes,ContentType:'image/webp',ETag:'"mock-etag"',Body:(async function*(){yield options.badRemoteBytes?Buffer.from('X'.repeat(options.expectedBytes)):options.bytes;})()};},async deleteObject(){assert.fail('no physical delete permitted');},async uploadFile(){assert.fail('file-stream path forbidden');}};
  client={async query(sql,params){if(sql==='BEGIN'){calls.push('BEGIN');return {rowCount:0};}if(sql.startsWith('SET LOCAL')){calls.push('SET LOCAL');return {rowCount:0};}if(sql.includes('public.basubasa_image_owner_admission_review_v1(')){
    calls.push('RECHECK_OWNER');
    if(options.admissionErr)throw Error('owner read failed');
    const allowed = !options.admissionMissing && !options.wrongOwner &&
      !options.deleting && !options.deactivated && !options.unverified &&
      (options.ownerStatus||'active')==='active' &&
      (options.ownerType||'normal')===params[1] &&
      (options.authVersion??3)===params[2] && params[0]===OWNER;
    return {rowCount:1,rows:[{allowed}]};
  }
  if(sql.startsWith('INSERT INTO public.media_assets')){calls.push('INSERT');assert.match(sql,/storage_provider,object_key/);assert.match(sql,/\$1,\$2,'r2'/);if(options.insertErr)throw Error('insert failed');const [mediaId,owner,key,purpose,bytes,width,height]=params;if(purpose===null || purpose===undefined)throw Object.assign(new Error('purpose NOT NULL'),{code:'23502'});return {rowCount:1,rows:[{id:options.rowMismatch?'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa':mediaId,owner_account_id:owner,storage_provider:'r2',object_key:key,media_type:'image',purpose,mime_type:'image/webp',size_bytes:String(bytes),width,height,status:'ready',public_delivery_status:'pending',public_delivery_approved_at:null,created_at:new Date().toISOString()}]};}if(sql==='COMMIT'){calls.push('COMMIT');if(options.commitErr)throw Error('commit ack lost');return {rowCount:0};}if(sql==='ROLLBACK'){calls.push('ROLLBACK');if(options.rollbackErr)throw Error('rollback network failure');state='verified';return {rowCount:0};}throw Error('Unexpected query '+sql);},release(err){calls.push(err?'release-discard':'release-ok');}};
  const pool={async connect(){calls.push('connect');return client;}};
  return {pool,journal,r2,calls,getState:()=>state};}
async function run(f,purpose='post_image',options={},changes={}){const e=env({...options,expectedBytes:f.bytes.length,bytes:f.bytes});const args={...make(f,purpose,changes),pool:e.pool,journal:e.journal,r2:e.r2};return {e,args};}
test('post image writes journal before R2 and uses one transaction for media and attach',async()=>fixture(async f=>{const {e,args}=await run(f);const result=await createAttestedImageMedia(args);assert.equal(result.media.id,MEDIA);assert.equal(result.media.purpose,'post');assert.equal(result.deliveryApproved,false);assert.equal(result.physicalDeletionAuthorized,false);assert.deepEqual(e.calls,['reserve','sending','PUT','HEAD','HEAD','GET','HEAD','verified','connect','BEGIN','SET LOCAL','RECHECK_OWNER','INSERT','attach','COMMIT','release-ok']);}));
test('avatar attaches to images bucket using avatar purpose',async()=>fixture(async f=>{const {e,args}=await run(f,'avatar');const result=await createAttestedImageMedia(args);assert.equal(result.media.purpose,'avatar');assert.equal(result.media.object_key,`avatars/${MEDIA}.webp`);assert.equal(e.getState(),'attached');}));
test('server-authenticated account mismatch fails before journal, storage or DB',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{}, {authenticatedAccountId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('anonymous actor cannot submit avatar',async()=>fixture(async f=>{const {e,args}=await run(f,'avatar',{}, {authenticatedAccountType:'anonymous'});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('wrong post image storage key rejected before remote or journal',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{}, {attempt:{...make(f).attempt,key:`avatars/${MEDIA}.webp`}});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('wrong avatar image storage key rejected before remote or journal',async()=>fixture(async f=>{const {e,args}=await run(f,'avatar',{}, {attempt:{...make(f,'avatar').attempt,key:`posts/images/${MEDIA}.webp`}});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('non-webp MIME refused without journal or storage',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{}, {attempt:{...make(f).attempt,contentType:'image/png'}});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('invalid dimensions refused before reservation',async()=>fixture(async f=>{const {e,args}=await run(f,'avatar',{}, {width:513});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('oversized attested image refused before storage or DB',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{}, {attempt:{...make(f).attempt,expectedBytes:20_000_001}});await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);assert.deepEqual(e.calls,[]);}));
test('hash mismatch blocks journal and all remote writes',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{}, {attempt:{...make(f).attempt,expectedSha256:'0'.repeat(64)}});await assert.rejects(createAttestedImageMedia(args),/SHA-256/);assert.deepEqual(e.calls,[]);}));
test('R2 write ambiguity remains journaled for reconciliation, no SQL media insert',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{putErr:true});await assert.rejects(createAttestedImageMedia(args),x=>x.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');assert.equal(e.getState(),'reconcile_required');assert.equal(e.calls.includes('connect'),false);}));
test('media insert failure rolls back and does not retry or delete R2',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{insertErr:true});await assert.rejects(createAttestedImageMedia(args),/insert failed/);assert.deepEqual(e.calls.slice(-4),['RECHECK_OWNER','INSERT','ROLLBACK','release-ok']);assert.equal(e.calls.filter(c=>c==='PUT').length,1);assert.equal(e.getState(),'verified');}));
test('journal attach failure rolls back on same transaction connection',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{attachErr:true});await assert.rejects(createAttestedImageMedia(args),/attachment blocked/);assert.deepEqual(e.calls.slice(-3),['attach','ROLLBACK','release-ok']);assert.equal(e.getState(),'verified');}));
test('mismatched attachment state refuses success and rolls back',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{attachMismatch:true});await assert.rejects(createAttestedImageMedia(args),/journal attachment not confirmed/);assert.ok(e.calls.includes('ROLLBACK'));assert.ok(!e.calls.includes('COMMIT'));}));
test('mismatched inserted media identity refuses success and rolls back',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{rowMismatch:true});await assert.rejects(createAttestedImageMedia(args),/expected identity/);assert.ok(e.calls.includes('ROLLBACK'));assert.ok(!e.calls.includes('attach'));}));
test('uncertain commit discards client, never attempts reupload or rollback',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{commitErr:true});await assert.rejects(createAttestedImageMedia(args),/commit ack lost/);assert.deepEqual(e.calls.slice(-2),['COMMIT','release-discard']);assert.equal(e.calls.filter(x=>x==='PUT').length,1);assert.ok(!e.calls.includes('ROLLBACK'));}));
test('failed rollback discards connection and leaves journal for repair',async()=>fixture(async f=>{const {e,args}=await run(f,'post_image',{insertErr:true,rollbackErr:true});await assert.rejects(createAttestedImageMedia(args),/insert failed/);assert.deepEqual(e.calls.slice(-2),['ROLLBACK','release-discard']);assert.equal(e.calls.filter(x=>x==='PUT').length,1);}));
test('review-only attachment coordinator not imported or switched on in live media routes',()=>{const route=fs.readFileSync(path.join(ROOT,'backend/routes/media.js'),'utf8');const server=fs.readFileSync(path.join(ROOT,'backend/server.js'),'utf8');const svc=fs.readFileSync(path.join(ROOT,'review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs'),'utf8');assert.doesNotMatch(route,/r2AttestedImageAttachment_REVIEW_ONLY/);assert.doesNotMatch(server,/r2AttestedImageAttachment_REVIEW_ONLY/);assert.match(svc,/confirmAttachedInTransaction/);assert.match(svc,/rightsReviewTransaction/);assert.doesNotMatch(svc,/deleteObject\(/);});

for(const [label,options] of [
 ['missing account',{admissionMissing:true}],
 ['suspended account',{ownerStatus:'suspended'}],
 ['restricted account',{ownerStatus:'restricted'}],
 ['banned account',{ownerStatus:'banned'}],
 ['account deletion started',{deleting:true}],
 ['account deactivated',{deactivated:true}],
 ['email unverified',{unverified:true}],
 ['revoked auth version',{authVersion:4}],
 ['account type changed',{ownerType:'anonymous'}],
 ['wrong owner id',{wrongOwner:true}],
]){
 test('transactional owner recheck rejects '+label+' after R2 readback',async()=>fixture(async f=>{
   const {e,args}=await run(f,'post_image',options);
   await assert.rejects(createAttestedImageMedia(args),x=>x.code==='R2_IMAGE_OWNER_REVALIDATION_REQUIRED');
   assert.equal(e.calls.filter(x=>x==='PUT').length,1);
   assert.ok(e.calls.includes('RECHECK_OWNER'));
   assert.ok(e.calls.includes('ROLLBACK'));
   assert.ok(!e.calls.includes('INSERT'));
   assert.ok(!e.calls.includes('attach'));
   assert.ok(!e.calls.includes('COMMIT'));
   assert.equal(e.getState(),'verified');
 }));
}
test('owner recheck DB errors never attach media',async()=>fixture(async f=>{
 const {e,args}=await run(f,'post_image',{admissionErr:true});
 await assert.rejects(createAttestedImageMedia(args),/owner read failed/);
 assert.ok(e.calls.includes('ROLLBACK'));
 assert.ok(!e.calls.includes('INSERT'));
 assert.ok(!e.calls.includes('COMMIT'));
}));
test('invalid authenticated auth version fails before storage and journal',async()=>fixture(async f=>{
 const {e,args}=await run(f,'post_image',{}, {authenticatedAuthVersion:undefined});
 await assert.rejects(createAttestedImageMedia(args),/Invalid authenticated/);
 assert.deepEqual(e.calls,[]);
}));
test('post image purpose agrees with the real PostgreSQL NOT NULL schema',()=>{const ddl=fs.readFileSync(path.join(ROOT,'runner/references/schema-only.sql'),'utf8');const svc=fs.readFileSync(path.join(ROOT,'review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs'),'utf8');assert.match(ddl,/purpose character varying\(20\) DEFAULT 'post'::character varying NOT NULL/);assert.match(svc,/purpose === 'avatar' \? 'avatar' : 'post'/);});
