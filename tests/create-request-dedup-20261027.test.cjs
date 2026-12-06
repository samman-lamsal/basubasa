'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {createRequire}=require('node:module'),crypto=require('node:crypto');
const local=createRequire(require.resolve('../backend/services/createRequestTransaction'));
const A='10000000-0000-4000-8000-000000000001',B='20000000-0000-4000-8000-000000000002',S='30000000-0000-4000-8000-000000000003';
const user={id:A,sessionId:S,authVersion:2,accountType:'anonymous'};
function key(now=Date.now()) {const h=now.toString(16).padStart(12,'0');return h.slice(0,8)+'-'+h.slice(8)+'-7000-8000-'+crypto.randomBytes(6).toString('hex');}
const live=require('../backend/services/createRequestTransaction');
const request=(k=key(),op='post_create',fields=['anonymous','text'])=>live.prepare({get:()=>k},op,fields);

// Synthetic serial transaction scheduler, NOT PostgreSQL concurrency or ACL
// acceptance. Run actual account transaction owner and actual receipt adapter.
function fixture(options={}) {
 const state={receipts:new Map(),objects:0,notifications:0},calls=[],releases=[];
 let tail=Promise.resolve(),connects=0,checks=0;
 const tm={exports:{}};
 vm.runInNewContext(fs.readFileSync(local.resolve('./accountWriterTransaction'),'utf8'),{module:tm,require:n=>n==='./readCapability'?{signedRead:async()=>{
   checks++;return options.denied?{outcome:'invalid'}:{outcome:'ok',account:{account_type:'anonymous',auth_version:2,status:'active',email_verified_at:'synthetic'}};
 }}:local(n)});
 const cm={exports:{}};vm.runInNewContext(fs.readFileSync(local.resolve('./createRequestTransaction'),'utf8'),{module:cm,require:n=>n==='./accountWriterTransaction'?tm.exports:local(n)});
 const fail=Object.assign(Error('synthetic transaction failure'),{code:'08006'});
 const pool={async connect(){connects++;let staged,unlock;
  return {async query(sql,p){calls.push({sql,p});
   if(sql==='BEGIN'){const wait=tail;tail=new Promise(r=>{unlock=r;});await wait;if(options.beginFail)throw fail;staged={receipts:new Map([...state.receipts].map(([k,v])=>[k,{...v}])),objects:state.objects,notifications:state.notifications};return {rowCount:0,rows:[]};}
   if(sql==='ROLLBACK'){if(options.rollbackFail)throw fail;staged=null;return {rowCount:0,rows:[]};}
   if(sql==='COMMIT'){if(options.commitReject)throw fail;Object.assign(state,staged);if(options.commitLost){options.commitLost=false;throw fail;}return {rowCount:0,rows:[]};}
   if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:1,rows:[{id:A},{id:B}]};
   if(sql.includes('basubasa_lock_session_for_share'))return {rowCount:1,rows:[{id:S}]};
   const id=p?.[0]+':'+p?.[1];
   if(sql.startsWith('INSERT INTO public.basubasa_create_requests')){
    if(options.permission)throw Object.assign(Error('denied'),{code:'42501'});
    if(options.dbExpired)throw Object.assign(Error('CREATE_KEY_EXPIRED'),{code:'23514'});
    if(staged.receipts.has(id))return {rowCount:0,rows:[]};
    staged.receipts.set(id,{operation:p[2],payload_hash:p[3],result_id:null,valid:true});return {rowCount:1,rows:[{}]};
   }
   if(sql.startsWith('SELECT operation'))return {rowCount:staged.receipts.has(id)?1:0,rows:[staged.receipts.get(id)]};
   if(sql.startsWith('UPDATE public.basubasa_create_requests')){
    if(options.expireAtFinish)return {rowCount:0,rows:[]};staged.receipts.get(id).result_id=p[2];return {rowCount:1,rows:[{result_id:p[2]}]};
   }
   if(sql==='SYNTHETIC_CREATE'){staged.objects++;staged.notifications++;if(options.workFail)throw fail;return {rowCount:1,rows:[{id:crypto.randomUUID()}]};}
   throw Error('Unexpected synthetic query');
  },release(e){releases.push(e);unlock?.();}};
 }};
 let workCalls=0;
 const run=(r,actor=user)=>cm.exports.run(pool,[actor.id],async client=>{workCalls++;const q=await client.query('SYNTHETIC_CREATE');return {success:true,[{post_create:'post',story_create:'story',highlight_create:'highlight',reel_comment_create:'comment'}[r.operation]]:{id:q.rows[0].id,content:'private content must never be cached'}};},{user:actor},r);
 return {state,calls,releases,run,fail,get workCalls(){return workCalls;},get connects(){return connects;},get checks(){return checks;}};
}

test('20 concurrent matching requests create one object and one notification (synthetic scheduler)',async()=>{
 const f=fixture(),r=request(),out=await Promise.all(Array.from({length:20},()=>f.run(r)));
 assert.equal(out.filter(x=>!x.replayed).length,1);assert.equal(out.filter(x=>x.replayed).length,19);
 assert.equal(f.state.objects,1);assert.equal(f.state.notifications,1);assert.equal(f.workCalls,1);assert.equal(f.state.receipts.size,1);
 for(const v of out.filter(x=>x.replayed)){assert.deepEqual(Object.keys(v),['success','replayed','receipt']);assert(!JSON.stringify(v).includes('private content'));assert(!JSON.stringify(v).includes(A));}
});
test('same key rejects changed payload/operation while another account has independent scope',async()=>{
 const f=fixture(),k=key();await f.run(request(k));
 await assert.rejects(f.run(request(k,'post_create',['different'])),e=>e.code==='CREATE_KEY_CONFLICT');
 await assert.rejects(f.run(request(k,'highlight_create',['text'])),e=>e.code==='CREATE_KEY_CONFLICT');
 await f.run(request(k),{...user,id:B});assert.equal(f.state.objects,2);assert.equal(f.state.receipts.size,2);
});
test('lost COMMIT followed by an explicit same-key retry resolves without replaying effects',async()=>{
 const f=fixture({commitLost:true}),r=request();await assert.rejects(f.run(r),e=>e===f.fail);
 assert.equal(f.connects,1);assert.equal(f.state.objects,1);assert.equal(f.releases[0],f.fail);
 assert(!f.calls.some(q=>q.sql==='ROLLBACK'));assert.equal((await f.run(r)).receipt.status,'committed');assert.equal(f.workCalls,1);
});
test('failure before commit rolls back both receipt and effects; explicit retry can create once',async()=>{
 const options={workFail:true},f=fixture(options),r=request();await assert.rejects(f.run(r));
 assert.equal(f.state.receipts.size,0);assert.equal(f.state.objects,0);options.workFail=false;
 assert.equal((await f.run(r)).success,true);assert.equal(f.state.objects,1);assert.equal(f.state.notifications,1);
});
test('failed BEGIN, ROLLBACK and uncertain COMMIT discard once, never automatically replay',async()=>{
 for(const options of [{beginFail:true},{workFail:true,rollbackFail:true},{commitReject:true}]){
  const f=fixture(options);await assert.rejects(f.run(request()));assert.equal(f.connects,1);assert.equal(f.releases.length,1);assert.equal(f.releases[0],f.fail);
  assert.equal(f.calls.filter(q=>q.sql==='ROLLBACK').length,options.workFail?1:0);
 }
});
test('session denial precedes receipt reads and cannot reveal a previous receipt',async()=>{
 const options={},f=fixture(options),r=request();await f.run(r);options.denied=true;const start=f.calls.length;
 await assert.rejects(f.run(r),e=>e.code==='SOCIAL_AUTHORIZATION_DENIED');assert.equal(f.workCalls,1);
 assert(!f.calls.slice(start).some(q=>q.sql.includes('basubasa_create_requests')));
});
test('receipt permission and final expiry failures are closed and atomic',async()=>{
 for(const options of [{permission:true},{expireAtFinish:true},{dbExpired:true}]){
  const f=fixture(options);await assert.rejects(f.run(request()));assert.equal(f.state.objects,0);assert.equal(f.state.receipts.size,0);
  assert.equal(f.calls.at(-1).sql,'ROLLBACK');
 }
});
test('all four operations return minimal receipts without content/identity replay',async()=>{
 for(const op of ['post_create','story_create','highlight_create','reel_comment_create']){
  const f=fixture(),r=request(key(),op,['semantic fields']);await f.run(r);const replay=await f.run(r);
  assert.equal(replay.replayed,true);assert.equal(f.workCalls,1);assert.deepEqual(Object.keys(replay.receipt),['status','resourceId']);
 }
});
test('embedded key time prevents recreation after bounded receipt purge',()=>{
 assert.throws(()=>request(key(Date.now()-86400001),'story_create',[]),e=>e.status===410);
 assert.throws(()=>request(key(Date.now()-604800001)),e=>e.status===410);
 assert.throws(()=>request(key(Date.now()+60000)),e=>e.status===410);
 for(const k of [undefined,'',crypto.randomUUID(),key()+'\n',key().slice(0,-6)+'ABCDEF','x'.repeat(1000)])
  assert.throws(()=>live.prepare({get:()=>k},'post_create',[]));
});
test('migration is unapplied invoker SQL with unique account keys, deferred ownership and bounded cleanup',()=>{
 const sql=fs.readFileSync(require.resolve('../backend/migrations/20261027_durable_create_requests_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/PRIMARY KEY\(account_id,request_key\)/);assert.match(sql,/DEFERRABLE INITIALLY DEFERRED/);
 assert.match(sql,/ON DELETE CASCADE/);assert.match(sql,/CREATE_RECEIPT_OWNER_MISMATCH/);assert.match(sql,/OLD.result_id IS NOT NULL/);
 assert(!/^\s*(GRANT|REVOKE)\b/im.test(sql));assert(!sql.includes('SECURITY DEFINER'));
 for(const table of ['posts','stories','story_highlights','reel_comments'])assert(sql.includes('FROM public.'+table+' WHERE id=r.result_id AND account_id=r.account_id'));
 const worker=fs.readFileSync(require.resolve('../backend/scripts/dataRetentionWorker'),'utf8');
 assert.match(worker,/basubasa_create_requests[\s\S]*LIMIT 100 FOR UPDATE SKIP LOCKED/);
 assert.match(worker,/BASUBASA_RETENTION_EXECUTE === '1'/);
});
