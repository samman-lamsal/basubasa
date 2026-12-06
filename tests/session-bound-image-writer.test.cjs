'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const {prepareImageCommand}=require('../backend/services/attachmentImageCommand');
const {attachImageInTransaction}=require('../review_proposals/sessionBoundImageWriter_REVIEW_ONLY.cjs');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,key='b'.repeat(64),now=1800000000000;
function input(purpose='post_image') {return {principal:{id:id(1),sessionId:id(2),accountType:'normal',authVersion:3},
 attempt:{attemptId:id(3),mediaId:id(4),ownerAccountId:id(1),kind:'images',contentType:'image/webp',key:`${purpose==='avatar'?'avatars':'posts/images'}/${id(4)}.webp`,expectedBytes:123,expectedSha256:'a'.repeat(64)},purpose,width:320,height:240};}
function row(purpose='post_image'){return {id:id(4),owner_account_id:id(1),object_key:`${purpose==='avatar'?'avatars':'posts/images'}/${id(4)}.webp`,storage_provider:'r2',media_type:'image',mime_type:'image/webp',purpose:purpose==='avatar'?'avatar':'post',size_bytes:'123',width:320,height:240,status:'ready',public_delivery_status:'pending',public_delivery_approved_at:null};}
for(const purpose of ['post_image','avatar'])test(`${purpose}: exact media identity is included in real signed payload`,()=>{
 const a=input(purpose),c=prepareImageCommand(a,key,now);
 const payload=`basubasa-image-attachment-v1|${purpose}|${id(3)}|${id(4)}|${id(1)}|${a.attempt.key}|${'a'.repeat(64)}|123|320|240`;
 assert.equal(c.payloadSha256,crypto.createHash('sha256').update(payload).digest('hex'));
 const body=JSON.parse(c.parameters[0]);assert.equal(body[6],c.payloadSha256);assert.equal(body[3],id(2));assert.equal(body[4],3);assert.equal(body[5],id(3));
 assert.equal(c.parameters[1],crypto.createHmac('sha256',Buffer.from(key,'hex')).update(c.parameters[0]).digest('hex'));
 assert.ok(Object.isFrozen(c.parameters));
});
test('changing signed media fields changes digest',()=>{
 const original=prepareImageCommand(input(),key,now).payloadSha256;
 for(const mutate of [x=>x.width++,x=>x.height++,x=>x.attempt.expectedBytes++,x=>x.attempt.expectedSha256='c'.repeat(64),x=>x.attempt.attemptId=id(5)]){
  const a=input();mutate(a);assert.notEqual(prepareImageCommand(a,key,now).payloadSha256,original);
 }
});
test('invalid/sessionless/mismatched commands refuse before SQL',async()=>{
 for(const mutate of [x=>x.principal.sessionId=undefined,x=>x.principal.authVersion=-1,x=>x.principal.authVersion=2147483648,x=>x.attempt.ownerAccountId=id(8),x=>x.attempt.key+='|injected',x=>x.attempt.expectedSha256+='\n',x=>x.width=2561,x=>x.attempt.mediaId+='\n']){
  const a=input();mutate(a);let calls=0;await assert.rejects(attachImageInTransaction({query:async()=>{calls++;}},a,key,now));assert.equal(calls,0);
 }
});
test('anonymous avatar refused while anonymous post-image preserves its account principal',()=>{
 const avatar=input('avatar');avatar.principal.accountType='anonymous';assert.throws(()=>prepareImageCommand(avatar,key,now));
 const post=input();post.principal.accountType='anonymous';assert.equal(JSON.parse(prepareImageCommand(post,key,now).parameters[0])[2],id(1));
});
test('adapter issues one parameterized function call and never separate table writes',async()=>{
 const calls=[];const result=await attachImageInTransaction({query:async(sql,params)=>{calls.push({sql,params});return {rowCount:1,rows:[{media:row()}]};}},input(),key,now);
 assert.equal(calls.length,1);assert.match(calls[0].sql,/basubasa_attach_image_session_review_v1/);assert.doesNotMatch(calls[0].sql,/INSERT|UPDATE|BEGIN|COMMIT/);
 assert.equal(calls[0].params.length,11);assert.equal(result.deliveryApproved,false);assert.equal(result.physicalDeletionAuthorized,false);
});
test('mutation after dispatch cannot change receipt validation identity',async()=>{
 const a=input();let resolve;const response=new Promise(r=>{resolve=r;});
 const pending=attachImageInTransaction({query:()=>response},a,key,now);
 a.attempt.mediaId=id(9);a.principal.id=id(9);a.width=1;resolve({rowCount:1,rows:[{media:row()}]});
 assert.equal((await pending).media.id,id(4));
});
test('foreign/approved/incomplete database receipts are refused',async()=>{
 for(const patch of [{owner_account_id:id(9)},{public_delivery_status:'approved'},{public_delivery_approved_at:'2026-01-01'},{width:100},{size_bytes:'999'},{status:'deleted'}])
  await assert.rejects(attachImageInTransaction({query:async()=>({rowCount:1,rows:[{media:{...row(),...patch}}]})},input(),key,now),/receipt rejected/);
 await assert.rejects(attachImageInTransaction({query:async()=>({rowCount:0,rows:[]})},input(),key,now),/receipt rejected/);
});
test('database failures propagate without retry or success synthesis',async()=>{
 let calls=0;const err=Object.assign(Error('synthetic database failure'),{code:'40001'});
 await assert.rejects(attachImageInTransaction({query:async()=>{calls++;throw err;}},input(),key,now),e=>e===err);assert.equal(calls,1);
});
test('SQL proposal is installation-blocked and preserves authorization/claim ordering',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../review_proposals/session_bound_image_writer_BLOCKED.sql'),'utf8');
 assert.ok(sql.indexOf('IMAGE_WRITER_OWNER_GRANTS_AND_TRIGGER_ORDER_NOT_ACCEPTED')<sql.indexOf('CREATE FUNCTION'));
 assert.ok(sql.indexOf('authorize_v1(')<sql.indexOf('basubasa_r2_claim_lock_review_v1('));
 assert.ok(sql.indexOf('basubasa_r2_claim_lock_review_v1(')<sql.indexOf('WHERE attempt_id=p_attempt FOR UPDATE'));
 assert.ok(sql.indexOf('INSERT INTO public.media_assets')<sql.indexOf("SET state='attached'"));
 assert.match(sql,/REVOKE ALL ON FUNCTION/);assert.doesNotMatch(sql,/GRANT |DISABLE TRIGGER|WHEN OTHERS/);
 assert.doesNotMatch(sql,/SELECT\s+\*|RETURNING\s+\*|%ROWTYPE/);
 assert.equal((sql.match(/expires_at>clock_timestamp\(\)/g)||[]).length,2);assert.match(sql,/ROLLBACK;\s*$/);
});
