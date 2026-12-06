'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Readable}=require('node:stream');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const id='ba74af76-e22c-46ab-8d92-bdc86b6fcb3e';
const video=Buffer.alloc(1024*1024+101,0x61);
const sha=crypto.createHash('sha256').update(video).digest('hex');
const {readVerifiedStoryRange}=require('../backend/services/verifiedStoryMedia');
const {InvalidMediaRange}=require('../backend/services/privateR2Range');
const {publicR2KeyBinding}=require('../backend/services/publicR2KeyBinding');
function makeRoute({range, scanSha=sha, actualBytes=video, overrideFinal={}, finalMissing=false, failSafety=false, privateOwner=false, getFail=false, metaPatch={}}={}){
 const row={id,object_key:`reels/videos/${id}.mp4`,purpose:'reel',media_type:'video',mime_type:'video/mp4',
  size_bytes:video.length,owner_is_private:privateOwner,storage_provider:'r2',video_scan_sha256:scanSha};
 const meta={ContentLength:video.length,ContentType:'video/mp4',ETag:'"video-etag"'};
 const calls=[];let lookups=0;const handlers={};
 const multer=()=>({single:()=>()=>{}});multer.memoryStorage=()=>({});multer.MulterError=class extends Error{};
 const router={get(p,...fns){handlers[p]=fns.at(-1)},post(){},use(){}};
 const r2={
  async headObject(args){calls.push('head');assert.equal(args.key,row.object_key);return {...meta,...metaPatch.head}},
  async getObject(args){calls.push('get');assert.equal(args.key,row.object_key);assert.equal(args.kind,'reels');
   assert.equal(args.ifMatch,meta.ETag);assert(args.abortSignal instanceof AbortSignal);
   if(getFail) throw Error('Synthetic storage failure');
   return {...meta,...metaPatch.get,Body:Readable.from([actualBytes])};},
  async createSignedReadUrl(){calls.push('signed');throw Error('VIDEO_TRANSFERABLE_SIGNED_URL_FORBIDDEN');}
 };
 const deps={
  '../services/safeErrorLog':{logFailureSafely(){},logError(){}},
  '../services/publicFailure':{imageUploadMessage:()=>''},
  express:{Router:()=>router},multer,sharp:()=>{},crypto,'fs/promises':{},path,
  '../middleware/auth':()=>{},'../middleware/optionalAuth':()=>{},
  '../services/publicMediaAccess':{findPublicMedia:async()=>{
   calls.push('lookup');lookups++;
   if(lookups===1)return {...row};
   return finalMissing?null:{...row,...overrideFinal};
  }},
  '../services/publicR2KeyBinding':require('../backend/services/publicR2KeyBinding'),
  '../services/publicR2HeadAttestation':require('../backend/services/publicR2HeadAttestation'),
  '../services/publicR2FinalEligibility':require('../backend/services/publicR2FinalEligibility'),
  '../services/verifiedPublicR2Image':{getVerifiedPublicImage:async()=>{throw Error('image route not covered')}},
  '../services/verifiedStoryMedia':{readVerifiedStoryRange},
  '../services/reelAudioDeliveryHold':{deliveryHoldClause:()=>''},
  '../services/privateR2Access':async()=>{},
  '../services/privateR2Range':{planPrivateRange:()=>{},InvalidMediaRange},
  '../middleware/requireUnrestricted':()=>{},
  '../middleware/accountUploadLimiter':{limitAccountUpload:()=>()=>{}},
  '../db':{query:async()=>{calls.push('safety');return {rowCount:failSafety?0:1}}},
  '../services/r2Storage':r2,
  '../services/r2Mirror':async()=>{},
  '../services/r2FirstMedia':{uploadVerified:async()=>{},cleanupUnreferenced:async()=>{}},
  '../services/mediaPublicUrl':()=>{},
  '../services/r2AttestedImageRouteReview':{isEnabledFor:()=>false},
  '../services/r2ImageReviewCutoverBinding':{requireImageReviewCutover:()=>{}},
  '../services/imageSafetyLimits':require('../backend/services/imageSafetyLimits')
 };
 const source=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8');
 const wrapped=vm.runInThisContext('(function(require,module,exports,process,console){\n'+source+'\n})',{filename:'public-video-route.vm.js'});
 const module={exports:{}};
 wrapped(k=>{assert(k in deps,`unrecognized import: ${k}`);return deps[k]},module,module.exports,
  {env:{NODE_ENV:'test',BASUBASA_PUBLIC_R2_DELIVERY:'1'}},{warn(){},error(){}});
 const req={method:'GET',params:{mediaId:id},user:null,get(k){return k==='Range'?range:undefined;}};
 const res={headers:{},statusCode:200,body:null,redirectTarget:null,_callbacks:{},
  set(k,v){if(typeof k==='object')Object.assign(this.headers,k);else this.headers[k]=v;return this},
  status(n){this.statusCode=n;return this},json(b){this.body=b;return this},
  sendStatus(n){this.statusCode=n;this.body='';return this},
  once(k,f){(this._callbacks[k] ||= []).push(f);return this},
  end(b){this.body=Buffer.isBuffer(b)?Buffer.from(b):b;for(const f of this._callbacks.finish||[])f();return this},
  redirect(n,url){this.statusCode=n;this.redirectTarget=url;return this},
  destroy(){this.destroyed=true}
 };
 return {calls,res,row,run:async()=>handlers['/public/:mediaId'](req,res)};
}

test('public Reel: 206 and exact bounded verified bytes; never issues R2 URL',async()=>{
 const x=makeRoute();await x.run();assert.equal(x.res.statusCode,206);
 assert.deepEqual(x.res.body,video.subarray(0,1024*1024));
 assert.equal(x.res.headers['Content-Range'],`bytes 0-${1024*1024-1}/${video.length}`);
 assert.deepEqual(x.calls,['lookup','safety','head','head','get','head','lookup']);
 assert(!x.calls.includes('signed'));
});
test('public Reel: explicit byte range is exactly returned with 206',async()=>{
 const x=makeRoute({range:'bytes=100-140'});await x.run();
 assert.equal(x.res.statusCode,206);assert.deepEqual(x.res.body,video.subarray(100,141));
 assert.equal(x.res.headers['Content-Range'],`bytes 100-140/${video.length}`);
});
test('public Reel: suffix byte range matches scanner-approved object',async()=>{
 const x=makeRoute({range:'bytes=-17'});await x.run();assert.equal(x.res.statusCode,206);
 assert.deepEqual(x.res.body,video.subarray(-17));
});
test('public Reel: invalid range yields 416 before R2 GET',async()=>{
 const x=makeRoute({range:'bytes=999999999-'});await x.run();
 assert.equal(x.res.statusCode,416);assert(!x.calls.includes('get'));
});
test('public Reel: same-size substituted object is denied without bytes',async()=>{
 const x=makeRoute({actualBytes:Buffer.alloc(video.length,0x62)});await x.run();
 assert.equal(x.res.statusCode,503);assert(!Buffer.isBuffer(x.res.body));assert(!x.calls.includes('signed'));
});
test('public Reel: missing scanner digest fails before object GET',async()=>{
 const x=makeRoute({scanSha:null});await x.run();assert.equal(x.res.statusCode,503);
 assert(!x.calls.includes('get'));
});
test('public Reel: digest changes after object read prevent HTTP response',async()=>{
 const x=makeRoute({overrideFinal:{video_scan_sha256:'f'.repeat(64)}});await x.run();
 assert.equal(x.res.statusCode,404);assert(!Buffer.isBuffer(x.res.body));
 assert(x.calls.includes('get'));
});
test('public Reel: revocation after object read prevents HTTP response',async()=>{
 const x=makeRoute({finalMissing:true});await x.run();assert.equal(x.res.statusCode,404);
 assert(x.calls.includes('get'));assert(!Buffer.isBuffer(x.res.body));
});
test('public Reel: private owner and failed safety block before GET',async()=>{
 for(const x of [makeRoute({privateOwner:true}),makeRoute({failSafety:true})]){
  await x.run();assert.equal(x.res.statusCode,404);assert(!x.calls.includes('get'));
 }
});
test('public Reel: changed ETag or response MIME fails without bytes',async()=>{
 for(const get of [{ETag:'"different"'},{ContentType:'application/octet-stream'},
                   {ContentLength:video.length-1},{ContentRange:'bytes 0-4/5'}]){
  const x=makeRoute({metaPatch:{get}});await x.run();assert.equal(x.res.statusCode,503);assert(!Buffer.isBuffer(x.res.body));
 }
});
test('public Reel: R2 failure fails unavailable, not a redirect',async()=>{
 const x=makeRoute({getFail:true});await x.run();assert.equal(x.res.statusCode,503);
 assert(!x.calls.includes('signed'));assert.equal(x.res.redirectTarget,null);
});
