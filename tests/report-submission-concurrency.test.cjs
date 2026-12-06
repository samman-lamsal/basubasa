'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm'),createRequire=require('node:module').createRequire;
const txRequire=createRequire(require.resolve('../backend/services/accountWriterTransaction')),txModule={exports:{}};
vm.runInNewContext(fs.readFileSync(txRequire.resolve('./accountWriterTransaction'),'utf8'),{module:txModule,require:name=>name==='./readCapability'?{signedRead:async client=>{client.capChecks=(client.capChecks||0)+1;return client.expire&&client.capChecks===2?{outcome:'invalid'}:{outcome:'ok',account:{account_type:'normal',auth_version:2,status:'active',email_verified_at:'synthetic'}};}}:txRequire(name)});
const reportModule={exports:{}};vm.runInNewContext(fs.readFileSync(require.resolve('../backend/services/reportCreationTransaction'),'utf8'),{module:reportModule,require:name=>{assert.equal(name,'./accountWriterTransaction');return txModule.exports;}});
const {submitReportAtomic}=reportModule.exports;
const reporter='11111111-1111-4111-8111-111111111111';
const target='22222222-2222-4222-8222-222222222222';
const payload={postId:target,reason:'spam',details:null};
const actor={id:reporter,sessionId:'33333333-3333-4333-8333-333333333333',authVersion:2,accountType:'normal'};
function fakeDatabase({failCommit=false,failRollback=false,uniqueReject=false,missing=false,revoked=false,expire=false}={}){
 let held=Promise.resolve();
 const activeReports=[];const clients=[];
 const pool={async connect(){
  const log=[];const releaseErrors=[];let unlock=null;
  const client={log,releaseErrors,expire,async query(sql,params){
   log.push({sql,params});
   if(sql==='BEGIN'||sql.startsWith('SET LOCAL'))return {rows:[],rowCount:0};
   if(sql==='ROLLBACK'){
    unlock?.();unlock=null;
    if(failRollback)throw Error('rollback disconnected');
    return {rows:[]};
   }
   if(sql==='COMMIT'){
    unlock?.();unlock=null;
    if(failCommit)throw Error('commit transport lost');
    return {rows:[]};
   }
   if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:1,rows:[{id:reporter}]};
   if(sql.includes('basubasa_lock_session_for_share'))return revoked?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:actor.sessionId}]};
   if(sql.startsWith('SELECT id FROM public.accounts WHERE id=')){
    const prior=held;
    held=new Promise(resolve=>{unlock=resolve;});
    await prior;
    return missing?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:reporter}]};
   }
   if(sql.includes('FROM public.posts WHERE id='))return {rowCount:1,rows:[{id:target}]};
   if(sql.includes('SELECT id FROM public.reports'))return activeReports.length?
    {rowCount:1,rows:[{id:'r1'}]}:{rowCount:0,rows:[]};
   if(sql.includes('INSERT INTO public.reports')){
    if(uniqueReject){const e=Error('duplicate');e.code='23505';e.constraint='basubasa_reports_active_unique_post';throw e;}
    activeReports.push({reporter,target});
    return {rowCount:1,rows:[{id:'r1',post_id:target,comment_id:null,reel_id:null,reel_comment_id:null,reason:'spam',details:null,status:'pending',created_at:'2026-10-17'}]};
   }
   throw Error('Unexpected SQL: '+sql);
  },release:e=>releaseErrors.push(e)};
  clients.push(client);return client;
 }};
 return {pool,clients,activeReports};
}
test('two simultaneous report submissions from one reporter create only one active report',async()=>{
 const db=fakeDatabase();
 const [a,b]=await Promise.all([
  submitReportAtomic(db.pool,reporter,payload,actor),submitReportAtomic(db.pool,reporter,payload,actor)]);
 assert.deepEqual([a.kind,b.kind],['created','duplicate']);
 assert.equal(db.activeReports.length,1);
 assert.equal(db.clients[0].log.at(-1).sql,'COMMIT');
 assert.equal(db.clients[1].log.at(-1).sql,'ROLLBACK');
 assert.equal(db.clients[0].releaseErrors[0],undefined);
 assert.equal(db.clients[1].releaseErrors[0],undefined);
});
test('reporter row lock acquired before checking target and duplicate report',async()=>{
 const db=fakeDatabase();await submitReportAtomic(db.pool,reporter,payload,actor);
 const queries=db.clients[0].log.map(q=>q.sql);
 assert(queries.indexOf('SELECT id FROM public.accounts WHERE id=$1 FOR UPDATE')<queries.findIndex(q=>q.includes('FROM public.posts WHERE id=')));
 assert(queries.findIndex(q=>q.includes('FROM public.posts WHERE id='))<queries.findIndex(q=>q.includes('SELECT id FROM public.reports')));
 assert(queries.findIndex(q=>q.includes('SELECT id FROM public.reports'))<queries.findIndex(q=>q.includes('INSERT INTO public.reports')));
});
test('missing reporter defers without inserting or emitting a successful result',async()=>{
 const db=fakeDatabase({missing:true});
 assert.equal((await submitReportAtomic(db.pool,reporter,payload,actor)).kind,'missingReporter');
 assert(!db.clients[0].log.some(q=>q.sql.includes('INSERT INTO')));
 assert.equal(db.clients[0].log.at(-1).sql,'ROLLBACK');
});
test('recognizes database uniqueness backstop but rolls back before returning conflict',async()=>{
 const db=fakeDatabase({uniqueReject:true});
 const r=await submitReportAtomic(db.pool,reporter,payload,actor);
 assert.equal(r.kind,'duplicate');
 assert.equal(db.clients[0].log.at(-1).sql,'ROLLBACK');
});
test('commit uncertainty discards database connection, never reports success',async()=>{
 const db=fakeDatabase({failCommit:true});
 await assert.rejects(submitReportAtomic(db.pool,reporter,payload,actor),/commit transport lost/);
 assert.equal(db.clients[0].log.at(-1).sql,'COMMIT');
 assert(!db.clients[0].log.some(q=>q.sql==='ROLLBACK'));
 assert(db.clients[0].releaseErrors[0] instanceof Error);
});

test('failed BEGIN is discarded with no rollback, release exactly once',async()=>{
 const error=Error('begin transport lost'),calls=[],released=[];
 const pool={connect:async()=>({query:async sql=>{calls.push(sql);throw error;},release:e=>released.push(e)})};
 await assert.rejects(submitReportAtomic(pool,reporter,payload,actor),e=>e===error);
 assert.deepEqual(calls,['BEGIN']);assert.deepEqual(released,[error]);
});

test('failed rollback and release preserve original SQL error',async()=>{
 const db=fakeDatabase({uniqueReject:true,failRollback:true});
 await assert.rejects(submitReportAtomic(db.pool,reporter,payload,actor),e=>e.code==='23505');
 assert.equal(db.clients[0].releaseErrors.length,1);assert.match(db.clients[0].releaseErrors[0].message,/rollback/);
 const error=Object.assign(Error('permission denied'),{code:'42501'});let releases=0;
 const pool={connect:async()=>({query:async sql=>{if(sql==='BEGIN'||sql==='ROLLBACK')return {};throw error;},release:()=>{releases++;throw Error('release failed');}})};
 await assert.rejects(submitReportAtomic(pool,reporter,payload,actor),e=>e===error);assert.equal(releases,1);
});
test('failed rollback is surfaced and discards the database connection',async()=>{
 const db=fakeDatabase({missing:true,failRollback:true});
 await assert.rejects(submitReportAtomic(db.pool,reporter,payload,actor),e=>e.code==='REPORT_ROLLBACK_FAILED');
 assert(db.clients[0].releaseErrors[0] instanceof Error);
});
test('new indexes remain review proposals and identity readiness stays disabled',()=>{
 const root=path.resolve(__dirname,'..');
 const proposal=fs.readFileSync(path.join(root,'review_proposals/20261017_reports_active_uniqueness_REVIEW_ONLY.sql'),'utf8');
 assert.equal((proposal.match(/CREATE UNIQUE INDEX/g)||[]).length,4);
 assert.match(proposal,/REVIEW ONLY/);
 const readiness=fs.readFileSync(path.join(root,'backend/services/identitySchemaReadiness.js'),'utf8');
 assert.match(readiness,/const IDENTITY_SCHEMA_READY = false/);
 assert.match(readiness,/const IDENTITY_WRITERS_READY = false/);
});
function loadReportRoute(outcome){
 const vm=require('node:vm');
 let handler;
 const router={post(path,...parts){if(path==='/') handler=parts.at(-1);}};
 const module={exports:{}};
 const source=fs.readFileSync(path.resolve(__dirname,'../backend/routes/reports.js'),'utf8');
 vm.runInNewContext(source,{module,console:{error(){}},require(name){
  if(name==='express')return {Router:()=>router};
  if(name==='../db')return {};
  if(name==='../services/safeErrorLog')return {logError(){}};
  if(name==='../middleware/auth')return (_req,_res,next)=>next();
  if(name==='../services/reportCreationTransaction')return {
   submitReportAtomic:async (_pool,_actor,args,authority)=>{assert.equal(authority.sessionId,actor.sessionId);if(args.reason!=='spam')throw Error('Reason altered');return outcome;}
  };
  throw Error('Unexpected require '+name);
 }});
 return handler;
}
async function invokeReportRoute(handler,body){
 const result={status:200,body:null};
 const res={status(code){result.status=code;return this;},json(body){result.body=body;return this;}};
 await handler({user:actor,body},res);
 return result;
}
test('report route preserves HTTP 201 success response contract',async()=>{
 const row={id:'r1',post_id:target,comment_id:null,reel_id:null,reel_comment_id:null,reason:'spam',details:null,status:'pending',created_at:'now'};
 const r=await invokeReportRoute(loadReportRoute({kind:'created',report:row}),payload);
 assert.equal(r.status,201);assert.equal(r.body.success,true);
 assert.equal(r.body.report.postId,target);assert.equal(r.body.report.reason,'spam');
});
test('report route preserves HTTP 409 duplicate response',async()=>{
 const r=await invokeReportRoute(loadReportRoute({kind:'duplicate'}),payload);
 assert.equal(r.status,409);assert.equal(r.body.error,'You already reported this content');
});
test('report route preserves HTTP 404 when target no longer exists',async()=>{
 const r=await invokeReportRoute(loadReportRoute({kind:'missing'}),payload);
 assert.equal(r.status,404);assert.equal(r.body.error,'Post not found or expired');
});

test('report intake rejects UUID-only authority before connecting',async()=>{let connected=0;await assert.rejects(submitReportAtomic({connect:async()=>connected++},reporter,payload),e=>e.code==='SOCIAL_AUTHORIZATION_DENIED');assert.equal(connected,0);});
test('revoked report session rolls back before inserting',async()=>{const db=fakeDatabase({revoked:true});await assert.rejects(submitReportAtomic(db.pool,reporter,payload,actor),e=>e.code==='SOCIAL_AUTHORIZATION_DENIED');assert(!db.clients[0].log.some(x=>x.sql.includes('INSERT INTO')));assert.equal(db.clients[0].log.at(-1).sql,'ROLLBACK');});
test('report final session expiry prevents commit after insertion',async()=>{const db=fakeDatabase({expire:true});await assert.rejects(submitReportAtomic(db.pool,reporter,payload,actor),e=>e.code==='SOCIAL_AUTHORIZATION_DENIED');assert(db.clients[0].log.some(x=>x.sql.includes('INSERT INTO')));assert(!db.clients[0].log.some(x=>x.sql==='COMMIT'));assert.equal(db.clients[0].log.at(-1).sql,'ROLLBACK');});
