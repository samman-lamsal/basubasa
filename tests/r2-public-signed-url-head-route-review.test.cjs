"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const root=path.join(__dirname,"..");
const id="ba74af76-e22c-46ab-8d92-bdc86b6fcb3e";
const row={id,object_key:`reels/videos/${id}.mp4`,purpose:"reel",media_type:"video",mime_type:"video/mp4",size_bytes:512,owner_is_private:false,video_scan_sha256:"a".repeat(64)}; // approved rows carry the scan digest
const goodHead={ContentLength:512,ContentType:"video/mp4",ETag:'"etag-1"'};
function makeRoute({envFlag="1",media=row,finalMedia=media,finalError=false,safety=1,head=goodHead,headError=false,verifyError=false}={}){
  const calls=[];const served={bytes:null};
  let lookups=0;
  const handlers={};
  const multer=function(){return {single:()=>()=>{}}};
  multer.memoryStorage=()=>({});multer.MulterError=class MulterError extends Error{};
  const router={post(){},get(p,...fn){handlers[p]=fn.at(-1)},use(){}};
  const deps={
    '../services/publicFailure':{imageUploadMessage:()=> 'Upload unavailable'},
  '../services/safeErrorLog':{logError(){}},
    express:{Router:()=>router},multer,sharp:()=>{},crypto:require("node:crypto"),
    "fs/promises":{},path,
    "../middleware/auth":()=>{},"../middleware/optionalAuth":()=>{},
    "../services/publicMediaAccess":{findPublicMedia:async()=>{
      calls.push("lookup");
      lookups++;
      if(lookups === 2){if(finalError) throw Error("eligibility read unavailable");return finalMedia;}
      return media;
    }},
    "../services/publicR2KeyBinding":require("../backend/services/publicR2KeyBinding"),
    "../services/publicR2HeadAttestation":require("../backend/services/publicR2HeadAttestation"),
    "../services/publicR2FinalEligibility":require("../backend/services/publicR2FinalEligibility"),
    "../services/verifiedPublicR2Image":{getVerifiedPublicImage:async()=>{throw Error("video path must not verify images")}},
    "../services/reelAudioDeliveryHold":{deliveryHoldClause:()=>""},
    "../services/privateR2Access":async()=>{},
    "../services/privateR2Range":{planPrivateRange:()=>{},InvalidMediaRange:class InvalidMediaRange extends Error{}},
    "../middleware/requireUnrestricted":()=>{},
    "../middleware/accountUploadLimiter":{limitAccountUpload:()=>()=>{}},
    "../db":{query:async()=>{calls.push("safety");return {rowCount:safety}}},
    "../services/r2Storage":{
      headObject:async args=>{calls.push("head");assert.equal(args.key,row.object_key);if(headError)throw Error("R2 unavailable");return head},
      createSignedReadUrl:async args=>{calls.push("signed");assert.equal(args.key,row.object_key);assert.equal(args.expiresIn,60);return "https://r2.test/presigned"}
    },
    "../services/r2Mirror":async()=>{},
    "../services/r2FirstMedia":{uploadVerified:async()=>{},cleanupUnreferenced:async()=>{}},
    "../services/mediaPublicUrl":()=>{},
    "../services/r2AttestedImageRouteReview":{isEnabledFor:()=>false},
    "../services/r2ImageReviewCutoverBinding":{requireImageReviewCutover:()=>{}},
    "../services/imageSafetyLimits":require("../backend/services/imageSafetyLimits"),
    // media.js:18 imports verified Story video ranges; not exercised by the public route.
    // Current contract: public video is delivered as SHA-256-verified bytes (media.js:899), never a signed URL.
    "../services/verifiedStoryMedia":{readVerifiedStoryRange:async({story,rangeHeader})=>{calls.push("verify");assert.equal(story.media_id,id);assert.equal(rangeHeader,undefined);
      if(verifyError)throw Object.assign(Error("digest mismatch"),{code:"STORY_MEDIA_BYTES_UNAVAILABLE"});
      served.bytes=Buffer.alloc(512,7);return {bytes:served.bytes,plan:{length:512,contentRange:"bytes 0-511/512"}};}}
  };
  const source=fs.readFileSync(path.join(root,"backend/routes/media.js"),"utf8");
  const wrapped=vm.runInThisContext("(function(require,module,exports,process,console){\n"+source+"\n})",{filename:"public-r2-route-review.vm.js"});
  const module={exports:{}};
  wrapped(name=>{assert(name in deps,`Unexpected import ${name}`);return deps[name]},module,module.exports,{env:{NODE_ENV:"test",BASUBASA_PUBLIC_R2_DELIVERY:envFlag}}, {error:()=>{}});
  const req={params:{mediaId:id},user:null,method:'GET',get:()=>undefined};
  const res={statusCode:200,body:null,redirectTarget:null,headers:{},set(k,v){if(typeof k==="object")Object.assign(this.headers,k);else this.headers[k]=v;return this},status(code){this.statusCode=code;return this},json(body){this.body=body;return this},redirect(code,url){this.statusCode=code;this.redirectTarget=url;return this},once(){},sendStatus(code){this.statusCode=code;return this},end(b){this.ended=Buffer.from(b);return this}};
  return {calls,res,served,run:()=>handlers["/public/:mediaId"](req,res)};
}
test("closed delivery feature returns 404 without even reading media",async()=>{
 const x=makeRoute({envFlag:"0"});await x.run();assert.equal(x.res.statusCode,404);assert.deepEqual(x.calls,[]);
});
test("moderation rejection prevents any R2 HEAD or signing",async()=>{
 const x=makeRoute({safety:0});await x.run();assert.equal(x.res.statusCode,404);assert.deepEqual(x.calls,["lookup","safety"]);
});
test("approved video with consistent R2 HEAD is served as digest-verified bytes, never a signed URL",async()=>{
 const x=makeRoute();await x.run();assert.equal(x.res.statusCode,206);assert.equal(x.res.redirectTarget,null);
 assert.deepEqual(x.calls,["lookup","safety","head","verify","lookup"]);assert.ok(!x.calls.includes("signed"));
 assert.deepEqual(x.res.ended,Buffer.alloc(512,7));assert.equal(x.res.headers["Content-Range"],"bytes 0-511/512");assert.equal(x.res.headers["Content-Type"],"video/mp4");
});
test("video digest verification failure returns 503 without bytes or signing",async()=>{
 const x=makeRoute({verifyError:true});await x.run();assert.equal(x.res.statusCode,503);assert.equal(x.res.ended,undefined);
 assert.deepEqual(x.calls,["lookup","safety","head","verify"]);
});
test("R2 length or MIME mismatch refuses URL after HEAD",async()=>{
 for(const head of [{...goodHead,ContentLength:511},{...goodHead,ContentType:"application/octet-stream"},{...goodHead,ETag:null}]){
   const x=makeRoute({head});await x.run();assert.equal(x.res.statusCode,404);assert.deepEqual(x.calls,["lookup","safety","head"]);
 }
});
test("failed R2 HEAD returns 503 without signing URL",async()=>{
 const x=makeRoute({headError:true});await x.run();assert.equal(x.res.statusCode,503);assert.deepEqual(x.calls,["lookup","safety","head"]);
});
test("wrong canonical R2 key refuses before any remote lookup",async()=>{
 const x=makeRoute({media:{...row,object_key:`reels/videos/00000000-0000-4000-8000-000000000000.mp4`}});await x.run();assert.equal(x.res.statusCode,404);assert.deepEqual(x.calls,["lookup","safety"]);
});

test("revocation or lost audience after R2 HEAD refuses signing",async()=>{
 for(const finalMedia of [null,{...row,video_scan_sha256:"b".repeat(64)},{...row,owner_is_private:true},{...row,object_key:`reels/videos/00000000-0000-4000-8000-000000000000.mp4`},{...row,size_bytes:513}]){
  const x=makeRoute({finalMedia});await x.run();assert.equal(x.res.statusCode,404);assert.deepEqual(x.calls,["lookup","safety","head","verify","lookup"]);
  assert.equal(x.res.ended,undefined);assert.ok(x.served.bytes.every(b=>b===0),"verified bytes scrubbed after refusal");
 }
});
test("final eligibility database error returns 503 without signing",async()=>{
 const x=makeRoute({finalError:true});await x.run();assert.equal(x.res.statusCode,503);assert.deepEqual(x.calls,["lookup","safety","head","verify","lookup"]);
 assert.equal(x.res.ended,undefined);assert.ok(x.served.bytes.every(b=>b===0),"verified bytes scrubbed after error");
});
