'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fsp=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const fs=require('node:fs');
const {createSignedAttestedImageMedia}=require('../review_proposals/r2SignedAttestedImageAttachment_REVIEW_ONLY.cjs');
const SESSION='00000000-0000-4000-8000-000000000001';
const OWNER='fa3b790d-cc3d-4fd7-8fb8-f6d2ec2265e6';
const MEDIA='8f96d955-cc3e-4d86-b877-531bd279e09f';
const ATTEMPT='2aae8f43-83e3-4d81-9fcd-3b15ac7259c8';
const KEY='b'.repeat(64);
async function fixture(fn){
 const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'basa-signed-image-'));
 const bytes=Buffer.from('Basubasa signed image attach integration test bytes');
 const file=path.join(dir,'test.webp');
 await fsp.writeFile(file,bytes,{mode:0o600});
 try{return await fn({bytes,file});}finally{await fsp.rm(dir,{recursive:true,force:true});}
}
function testEnv(f,{purpose='post_image',badReceipt=false,queryError=false,commitError=false,r2Error=false}={}){
 const calls=[];let attempts=0;
 const objectKey=`${purpose==='avatar'?'avatars':'posts/images'}/${MEDIA}.webp`;
 const attempt={attemptId:ATTEMPT,mediaId:MEDIA,ownerAccountId:OWNER,kind:'images',key:objectKey,
  filePath:f.file,contentType:'image/webp',expectedBytes:f.bytes.length,expectedSha256:crypto.createHash('sha256').update(f.bytes).digest('hex')};
 const row={id:MEDIA,owner_account_id:badReceipt?'ffffffff-ffff-4fff-8fff-ffffffffffff':OWNER,
  object_key:objectKey,storage_provider:'r2',media_type:'image',mime_type:'image/webp',purpose:purpose==='avatar'?'avatar':'post',
  size_bytes:String(f.bytes.length),width:128,height:120,status:'ready',public_delivery_status:'pending',public_delivery_approved_at:null};
 const journal={async reserve(a){calls.push('reserve');assert.equal(a.attemptId,ATTEMPT);},
  async markPossiblyWritten(){calls.push('possibly_written');},
  async markVerified(){calls.push('verified');},
  async markNeedsReconciliation(){calls.push('reconciliation');}};
 const r2={
  async uploadBuffer({kind,key,buffer}){calls.push('PUT');assert.equal(kind,'images');assert.equal(key,objectKey);assert.deepEqual(buffer,f.bytes);attempts++;if(r2Error)throw Error('unknown PUT result');return {provider:'r2',key};},
  async headObject(){calls.push('HEAD');return {ContentLength:f.bytes.length,ContentType:'image/webp',ETag:'"test-etag"'};},
  async getObject({kind,key,ifMatch}){calls.push('GET');assert.equal(kind,'images');assert.equal(key,objectKey);assert.equal(ifMatch,'"test-etag"');return {ContentLength:f.bytes.length,ContentType:'image/webp',ETag:'"test-etag"',Body:(async function*(){yield f.bytes;})()};}
 };
 const client={async query(sql,params){
  if(sql==='BEGIN'){calls.push('BEGIN');return {};}
  if(sql.startsWith('SET LOCAL')){calls.push('SET LOCAL');return {};}
  if(sql.includes('public.basubasa_attach_image_session_review_v1(')){
   calls.push('SIGNED_FUNCTION');assert.equal(params.length,11);
   assert.deepEqual(JSON.parse(params[0]).slice(0,6),['basubasa-attachment-v1',purpose,OWNER,SESSION,3,ATTEMPT]);
   assert.equal(params[3],ATTEMPT);assert.equal(params[4],MEDIA);assert.equal(params[5],OWNER);
   assert.equal(params[6],objectKey);assert.equal(params[7],attempt.expectedSha256);
   assert.equal(params[8],f.bytes.length);assert.equal(params[9],128);assert.equal(params[10],120);
   assert.equal(params[1],crypto.createHmac('sha256',Buffer.from(KEY,'hex')).update(params[0]).digest('hex'));
   if(queryError)throw Error('attachment failed');
   return {rowCount:1,rows:[{media:row}]};
  }
  if(sql==='COMMIT'){calls.push('COMMIT');if(commitError)throw Error('commit acknowledgment lost');return {};}
  if(sql==='ROLLBACK'){calls.push('ROLLBACK');return {};}
  throw Error('Unexpected independent DML: '+sql);
 },release(error){calls.push(error?'DISCARD':'RELEASE');}};
 const pool={async connect(){calls.push('CONNECT');return client;}};
 const props={pool,journal,r2,attempt,authenticatedAccountId:OWNER,authenticatedAccountType:'normal',
  authenticatedAuthVersion:3,authenticatedSessionId:SESSION,purpose,width:128,height:120,signingKey:KEY};
 return {calls,props,getPuts:()=>attempts};
}
test('signed image route: verified R2 readback precedes exactly one atomic signed SQL call and commit',()=>fixture(async f=>{
 const e=testEnv(f);const result=await createSignedAttestedImageMedia(e.props);
 assert.equal(result.media.id,MEDIA);assert.equal(result.deliveryApproved,false);assert.equal(result.physicalDeletionAuthorized,false);
 assert.deepEqual(e.calls,['reserve','possibly_written','PUT','HEAD','HEAD','GET','HEAD','verified','CONNECT','BEGIN','SET LOCAL','SIGNED_FUNCTION','COMMIT','RELEASE']);
 assert.equal(e.getPuts(),1);
}));
test('avatar route uses same session authorization and canonical avatar key',()=>fixture(async f=>{
 const e=testEnv(f,{purpose:'avatar'});
 assert.equal((await createSignedAttestedImageMedia(e.props)).media.purpose,'avatar');
 assert.equal(e.calls.filter(s=>s==='SIGNED_FUNCTION').length,1);
}));
test('bad session, auth version, signing key, owner, dimensions, content hash and anonymous avatar fail before journal/R2',()=>fixture(async f=>{
 for(const mutate of [x=>{x.authenticatedSessionId='missing';},x=>{x.authenticatedAuthVersion=-1;},x=>{x.signingKey='invalid';},
  x=>{x.attempt={...x.attempt,ownerAccountId:SESSION};},x=>{x.width=3000;},
  x=>{x.attempt={...x.attempt,expectedSha256:'bad'};},x=>{x.purpose='avatar';x.authenticatedAccountType='anonymous';}]){
  const e=testEnv(f);mutate(e.props);await assert.rejects(createSignedAttestedImageMedia(e.props));assert.deepEqual(e.calls,[]);
 }
}));
test('source changed before PUT prevents journal reservation and any R2 access',()=>fixture(async f=>{
 const e=testEnv(f);e.props.attempt={...e.props.attempt,expectedSha256:'0'.repeat(64)};
 await assert.rejects(createSignedAttestedImageMedia(e.props),/SHA-256/);assert.deepEqual(e.calls,[]);
}));
test('ambiguous PUT refuses signed SQL, keeps journal for reconciliation and never retries/deletes',()=>fixture(async f=>{
 const e=testEnv(f,{r2Error:true});
 await assert.rejects(createSignedAttestedImageMedia(e.props),{code:'R2_UPLOAD_RECONCILIATION_REQUIRED'});
 assert.deepEqual(e.calls,['reserve','possibly_written','PUT','reconciliation']);assert.equal(e.getPuts(),1);
}));
test('forged SQL receipt rolls back instead of independent media or journal writes',()=>fixture(async f=>{
 const e=testEnv(f,{badReceipt:true});
 await assert.rejects(createSignedAttestedImageMedia(e.props),/receipt rejected/);
 assert.deepEqual(e.calls.slice(-4),['SET LOCAL','SIGNED_FUNCTION','ROLLBACK','RELEASE']);
 assert.equal(e.calls.includes('COMMIT'),false);assert.equal(e.getPuts(),1);
}));
test('SQL failure propagates, rolls back transaction and never retries upload',()=>fixture(async f=>{
 const e=testEnv(f,{queryError:true});await assert.rejects(createSignedAttestedImageMedia(e.props),/attachment failed/);
 assert.deepEqual(e.calls.slice(-3),['SIGNED_FUNCTION','ROLLBACK','RELEASE']);assert.equal(e.getPuts(),1);
}));
test('uncertain COMMIT discards connection without a rollback or second PUT',()=>fixture(async f=>{
 const e=testEnv(f,{commitError:true});await assert.rejects(createSignedAttestedImageMedia(e.props),/acknowledgment lost/);
 assert.deepEqual(e.calls.slice(-2),['COMMIT','DISCARD']);assert.equal(e.calls.includes('ROLLBACK'),false);assert.equal(e.getPuts(),1);
}));
test('review cutover assembly injects signed coordinator, no older account-only insert',()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs'),'utf8');
 assert.match(source,/coordinator:input=>createSignedAttestedImageMedia\(\{\.\.\.input,signingKey\}\)/);
 assert.match(source,/typeof signingKey!=='string'/);
 assert.doesNotMatch(source,/createAttestedImageMedia\(/);
 const gate=fs.readFileSync(path.resolve(__dirname,'../backend/services/r2AttestedImageRouteReview.js'),'utf8');
 assert.match(gate,/const RELEASE_APPROVED_IN_SOURCE = false/);
});
