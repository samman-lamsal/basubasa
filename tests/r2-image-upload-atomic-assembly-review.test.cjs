'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createImageUploadCutoverAssembly}=require('../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
const root=path.resolve(__dirname,'..');
const accountId='5c96545b-34a2-4799-a9c1-bb23281770c9';
const principal={id:accountId,accountType:'normal',authVersion:1};
const dummyR2=Object.freeze({uploadBuffer(){},headObject(){},getObject(){}});
function webPool(allowed=true){let calls=[];return {calls,async query(sql,args){calls.push({sql,args});return {rowCount:1,rows:[{allowed}]};},connect(){throw Error('WEB_POOL_CANNOT_BORROW_WORKER');}};}
function loginPool(){return {connect(){throw Error('LOGIN_SESSION_ONLY_BORROWED_FOR_AUTHORIZED_UPLOAD');}};}
function res(){return {headers:{},statusCode:200,set(k,v){this.headers[k]=v;return this;},status(n){this.statusCode=n;return this;},json(data){this.data=data;return this;}};}
test('cutover assembly rejects web pool reuse and missing R2 before work begins',()=>{
 const web=webPool();
 for(const arg of [{},{webPool:web,loginPool:web,r2:dummyR2,signingKey:'b'.repeat(64)},{webPool:web,loginPool:loginPool()},
 {webPool:web,loginPool:loginPool(),r2:dummyR2},{webPool:web,loginPool:loginPool(),r2:{uploadBuffer(){},headObject(){}}}]){
  assert.throws(()=>createImageUploadCutoverAssembly(arg));
 }
});
test('assembly joins both review-only dependencies without enabling any route',()=>{
 const web=webPool();const cutover=createImageUploadCutoverAssembly({webPool:web,loginPool:loginPool(),r2:dummyR2,signingKey:'b'.repeat(64)});
 assert.equal(Object.isFrozen(cutover),true);
 assert.deepEqual(Object.keys(cutover).sort(),['attachPrivate','avatarLimiter','imageLimiter']);
 assert.equal(web.calls.length,0);
});
test('image quota passes only server-authenticated identity using EXECUTE-only SQL',async()=>{
 const web=webPool(true);const assembly=createImageUploadCutoverAssembly({webPool:web,loginPool:loginPool(),r2:dummyR2,signingKey:'b'.repeat(64)});
 let next=0;await assembly.imageLimiter({user:principal,body:{accountId:'attacker'}},res(),()=>{next++;});
 assert.equal(next,1);assert.equal(web.calls.length,1);
 assert.match(web.calls[0].sql,/SELECT public\.basubasa_reserve_upload_attempt_review_v1/);
 assert.deepEqual(web.calls[0].args,[accountId,'image']);
});
test('quota rejection prevents downstream attach and uses 429',async()=>{
 const web=webPool(false);const assembly=createImageUploadCutoverAssembly({webPool:web,loginPool:loginPool(),r2:dummyR2,signingKey:'b'.repeat(64)});
 let next=0;const response=res();await assembly.avatarLimiter({user:principal},response,()=>{next++;});
 assert.equal(next,0);assert.equal(response.statusCode,429);
 assert.deepEqual(web.calls[0].args,[accountId,'avatar']);
});
test('quota SQL error fails closed with 503 before multipart or upload',async()=>{
 const web=webPool();web.query=async()=>{throw Error('no EXECUTE permission')};
 const a=createImageUploadCutoverAssembly({webPool:web,loginPool:loginPool(),r2:dummyR2,signingKey:'b'.repeat(64)});
 const response=res();await a.imageLimiter({user:principal},response,()=>assert.fail('must not proceed'));
 assert.equal(response.statusCode,503);
});
test('unverified or forbidden authenticated principal cannot start attach',async()=>{
 const a=createImageUploadCutoverAssembly({webPool:webPool(),loginPool:loginPool(),r2:dummyR2,signingKey:'b'.repeat(64)});
 await assert.rejects(a.attachPrivate({principal:null,purpose:'post_image'}),{code:'R2_IMAGE_CUTOVER_NOT_ACCEPTED'});
 await assert.rejects(a.attachPrivate({principal:{...principal,accountType:'anonymous'},purpose:'avatar'}),{code:'R2_IMAGE_CUTOVER_NOT_ACCEPTED'});
});
test('assembly delegates restricted worker to attested coordinator and receipt validator only',()=>{
 const src=fs.readFileSync(path.join(root,'review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs'),'utf8');
 assert.match(src,/createDedicatedImageLoginBoundary\(\{loginPool,webPool\}\)/);
 assert.match(src,/quota\.limitAccountUpload\('image',webPool\)/);
 assert.match(src,/quota\.limitAccountUpload\('avatar',webPool\)/);
 assert.match(src,/attestedImage\.reviewAttach\(/);
 assert.match(src,/createSignedAttestedImageMedia\(/);
 assert.doesNotMatch(src,/createAttestedImageMedia\(/);
 assert.match(src,/confirmPrivateReceipt\(/);
 assert.doesNotMatch(src,/require\(['"]\.\.\/backend\/db['"]\)/);
 assert.doesNotMatch(src,/DELETE\s+FROM|DeleteObjectCommand|public_delivery_approved_at\s*=/i);
});
test('assembly is never imported by production routes, bootstrap, or executable migration',()=>{
 const assembly='r2ImageUploadCutoverAssembly_REVIEW_ONLY';
 for(const name of ['backend/routes/media.js','backend/server.js','backend/middleware/accountUploadLimiter.js']){
  const file=path.join(root,name);if(fs.existsSync(file))assert.doesNotMatch(fs.readFileSync(file,'utf8'),new RegExp(assembly));
 }
 const activeRoute=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8');
 assert.match(activeRoute,/requireImageReviewCutover\(req\)/);
 assert.doesNotMatch(activeRoute,/workerBoundary: undefined/);
 assert.match(fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
});
