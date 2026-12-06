'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const Module = require('node:module');
const {makeMetadataOnlyCopyrightHttpHandler} = require('../review_proposals/metadataOnlyCopyrightHttpHandler_REVIEW_ONLY.cjs');

const root=path.resolve(__dirname,'..');
const validAccount='a4853eac-df8e-4b81-b12b-a7e4c82ce43f';
const validTarget='25f893a7-f68c-4b5a-a6ea-4e7fe986849a';
const validSession='36da385c-8f73-4d2e-9235-8cc03378c9b7';
const validUser={id:validAccount,sessionId:validSession,authVersion:7};
const validReceipt='8eae3345-899f-4db2-bd88-9307dcf71444';
const body=()=>({targetType:'post',targetId:validTarget,legalName:'Test Copyright Claimant',
 workDescription:'An original artistic work is described here.',
 rightsExplanation:'The account is allegedly using the work without authorization.',
 signature:'Test Copyright Claimant',goodFaith:true,accuracy:true});
const pool={query(){throw Error('Never call mocked pool in injected HTTP handler test')}};
const accepted=()=>({http:202,metadataOnly:true,caseId:validReceipt,mediaPreserved:false,storagePresence:'not_verified'});
function resFixture(){
 const res={code:null,headers:null,payload:null,set(h){this.headers=h;return this;},
   status(n){this.code=n;return this;},json(v){this.payload=v;return this;}};
 return res;
}
async function send(options={}){
 const enabled=options.enabled??true;
 const user=Object.hasOwn(options,'user')?options.user:validUser;
 const data=Object.hasOwn(options,'data')?options.data:body();
 const outcome=Object.hasOwn(options,'outcome')?options.outcome:accepted();
 const submit=options.submit;
 const res=resFixture(),seen=[];
 const handler=makeMetadataOnlyCopyrightHttpHandler({pool,enabled:()=>enabled,
  submit:submit|| (async(p,a,b)=>{seen.push({p,a,b});return outcome;})});
 await handler({user,body:data,headers:{authorization:'Bearer a-valid-only-if-middleware-says-so'}},res);
 return {res,seen};
}
test('review endpoint stays invisible while flag is disabled, even with a valid account',async()=>{
 const {res,seen}=await send({enabled:false});
 assert.equal(res.code,404);assert.equal(seen.length,0);
 assert.equal(res.payload.success,false);assert.match(res.headers['Cache-Control'],/no-store/);
});
test('no valid server-verified user: no intake, no DB, generic 401',async()=>{
 for(const user of [undefined,null,{}, {id:'not-uuid'},{id:''},{id:validAccount},{...validUser,sessionId:'bad'},
   {...validUser,authVersion:null},{...validUser,authVersion:-1}]){
  const {res,seen}=await send({user});assert.equal(res.code,401);assert.equal(seen.length,0);
 }
});
test('client-supplied claimant account ID cannot replace authenticated principal',async()=>{
 const data={...body(),claimantAccountId:'ec5230d2-e886-44b8-8fe1-f4df66cf9c4a'};
 const {res,seen}=await send({data});
 assert.equal(res.code,400);assert.equal(seen.length,0);
});
test('validated authenticated identity is the only account sent to intake',async()=>{
 const data=body();const {res,seen}=await send({data});
 assert.equal(res.code,202);assert.equal(seen.length,1);
 assert.strictEqual(seen[0].a,validUser);assert.strictEqual(seen[0].b,data);
});
test('malformed and absent declaration bodies fail before intake',async()=>{
 for(const data of [undefined,{},[],null,{...body(),accuracy:false},
   {...body(),targetType:'story'},{...body(),targetId:'not-uuid'},
   {...body(),signature:''},{...body(),accountId:validAccount}]){
  const {res,seen}=await send({data});assert.equal(res.code,400);assert.equal(seen.length,0);
 }
});
test('valid receipt says only metadata received, no storage or decision assertion',async()=>{
 const {res}=await send();assert.equal(res.code,202);
 assert.deepEqual(res.payload.receipt,{id:validReceipt,kind:'metadata_only',mediaPreserved:false,storagePresence:'not_verified'});
 assert.doesNotMatch(JSON.stringify(res.payload),/approved|infringement confirmed|media was preserved|takedown completed/i);
 assert.equal(res.payload.success,true);
});
test('successful receipt does not echo copyright narrative or user identity',async()=>{
 const data=body();const {res}=await send({data});const sent=JSON.stringify(res.payload);
 for(const s of [validAccount,validTarget,data.signature,data.workDescription,data.rightsExplanation])
  assert.equal(sent.includes(s),false,'body must not echo '+s.slice(0,8));
});
test('standard preflight caching and MIME-sniff guards apply to every response',async()=>{
 for(const x of [{enabled:false},{user:undefined},{data:{}},{outcome:{rollback:true,http:429}},{}]){
  const {res}=await send(x);
  assert.equal(res.headers['Cache-Control'],'private, no-store');
  assert.equal(res.headers.Vary,'Authorization');
  assert.equal(res.headers['X-Content-Type-Options'],'nosniff');
 }
});
test('quota, duplicate, retainable content, and verified email refusals map to safe statuses',async()=>{
 for(const code of [400,403,409,429,503]){
  const {res}=await send({outcome:{rollback:true,http:code,reason:'SENSITIVE_DATABASE_ERROR'}});
  assert.equal(res.code,code);assert.equal(res.payload.success,false);
  assert.equal(JSON.stringify(res.payload).includes('SENSITIVE_DATABASE_ERROR'),false);
 }
});
test('unknown refusal status and invalid success objects fail closed',async()=>{
 for(const outcome of [null,undefined,{}, {http:202}, {...accepted(),mediaPreserved:true},
   {...accepted(),storagePresence:'verified'}, {...accepted(),caseId:'bad'},
   {...accepted(),http:200},{...accepted(),rollback:'not-a-boolean'},{rollback:true,http:418}]){
  const {res}=await send({outcome});assert.equal(res.code,503);
  assert.equal(res.payload.success,false);
 }
});
test('transaction/DB errors are sanitized; request values never enter logs',async()=>{
 const old=console.error;const logs=[];console.error=(...args)=>logs.push(args.join(' '));
 try{
  const {res}=await send({submit:async()=>{throw Error('sensitive DB claimant email and key');}});
  assert.equal(res.code,503);assert.equal(JSON.stringify(res.payload).includes('sensitive'),false);
  assert.deepEqual(logs,['Metadata-only copyright intake unavailable']);
 } finally{console.error=old;}
});
test('dependency injection requires explicit pool and cannot silently open runtime DB',()=>{
 assert.throws(()=>makeMetadataOnlyCopyrightHttpHandler({}),TypeError);
 assert.throws(()=>makeMetadataOnlyCopyrightHttpHandler({pool,submit:4}),TypeError);
 assert.throws(()=>makeMetadataOnlyCopyrightHttpHandler({pool,enabled:'yes'}),TypeError);
});
test('production server does not mount or import the review-only HTTP route',()=>{
 const server=fs.readFileSync(path.join(root,'backend/server.js'),'utf8');
 assert.doesNotMatch(server,/metadataOnlyCopyrightExpressRouter_REVIEW_ONLY/);
 assert.doesNotMatch(server,/metadataOnlyCopyrightHttpHandler_REVIEW_ONLY/);
 const standard=fs.readFileSync(path.join(root,'backend/routes/copyright.js'),'utf8');
 assert.doesNotMatch(standard,/metadataOnlyCopyrightExpressRouter_REVIEW_ONLY/);
});
test('review-only Express adapter always places actual requireAuth before handler',()=>{
 const src=fs.readFileSync(path.join(root,'review_proposals/metadataOnlyCopyrightExpressRouter_REVIEW_ONLY.cjs'),'utf8');
 assert.match(src,/require\('\.\.\/backend\/middleware\/auth'\)/);
 assert.match(src,/router\.post\('\/notices',requireAuth,makeMetadataOnlyCopyrightHttpHandler\(\{pool\}\)\)/);
 assert.doesNotMatch(src,/app\.use\(/);
});
test('reference existing copyright notice validation, shared quota and media-removal fence',()=>{
 const handler=fs.readFileSync(path.join(root,'review_proposals/metadataOnlyCopyrightHttpHandler_REVIEW_ONLY.cjs'),'utf8');
 const intake=fs.readFileSync(path.join(root,'review_proposals/rightsMetadataOnlyIntake_REVIEW_ONLY.cjs'),'utf8');
 const fence=fs.readFileSync(path.join(root,'backend/services/mediaCleanupObjectRemover.js'),'utf8');
 assert.match(handler,/validateNotice\(req\.body\)/);
 assert.match(handler,/submitMetadataRightsViaCapability/);
 assert.doesNotMatch(handler,/submitMetadataOnlyNotice/);
 assert.match(intake,/checkCopyrightNoticeAdmission\(client, authenticatedAccountId/);
 assert.match(intake,/requireMetadataTable:true/);
 assert.match(fence,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
