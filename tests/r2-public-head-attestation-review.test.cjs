"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {publicR2HeadAttestation:verify}=require("../backend/services/publicR2HeadAttestation");
const {publicR2KeyBinding:bind}=require("../backend/services/publicR2KeyBinding");
const root=path.join(__dirname,"..");
const id="1177e849-9885-47fb-936d-3475079de4ce";
const media={id,object_key:`posts/images/${id}.webp`,purpose:"post",media_type:"image",mime_type:"image/webp",size_bytes:"1024"};
const head={ContentLength:1024,ContentType:"image/webp",ETag:'"some-etag"'};
const binding=bind(media);

test("verified approved object accepts exact size, type, canonical key and ETag",()=>{
 assert(binding);
 assert.equal(verify(media,binding,head),true);
 assert.equal(verify({...media,size_bytes:1024},binding,head),true);
});
test("remote byte count mismatch and invalid recorded length fail closed",()=>{
 for (const ContentLength of [1023,1025,0,-1,NaN,Infinity,1.5,Number.MAX_SAFE_INTEGER+1,null])
   assert.equal(verify(media,binding,{...head,ContentLength}),false);
 for (const size_bytes of [null,0,-1,"no",NaN,1.5,Infinity,"10485761"])
   assert.equal(verify({...media,size_bytes},binding,head),false);
});
test("MIME substitution and missing metadata never yield attestation",()=>{
 for (const ContentType of [undefined,null,"application/octet-stream","image/png","video/mp4",""])
   assert.equal(verify(media,binding,{...head,ContentType}),false);
 for (const fake of [null,undefined,{},[],"fake"])
   assert.equal(verify(media,binding,fake),false);
});
test("missing, malformed or control-character entity tags are refused",()=>{
 for (const ETag of [null,undefined,"", "abc", '""', '"a\nb"', '"a\rb"', '"bad\u0000"', '"'+'x'.repeat(260)+'"'])
  assert.equal(verify(media,binding,{...head,ETag}),false);
});
test("binding mismatches and wrong bucket refuse before signing",()=>{
 assert.equal(verify({...media,object_key:`posts/images/00000000-0000-4000-8000-000000000000.webp`},binding,head),false);
 assert.equal(verify(media,{...binding,kind:"unknown"},head),false);
 assert.equal(verify(media,null,head),false);
});
test("videos are bounded to 50MB, images to safety scanner capacity",()=>{
 const reel={...media,purpose:"reel",media_type:"video",mime_type:"video/mp4",object_key:`reels/videos/${id}.mp4`,size_bytes:50_000_000};
 const b=bind(reel);
 assert(b);
 assert.equal(verify(reel,b,{...head,ContentLength:50_000_000,ContentType:"video/mp4"}),true);
 assert.equal(verify({...reel,size_bytes:50_000_001},b,{...head,ContentLength:50_000_001,ContentType:"video/mp4"}),false);
 const img={...media,size_bytes:8_000_000};
 assert.equal(verify(img,binding,{...head,ContentLength:8_000_000}),true);
 assert.equal(verify({...img,size_bytes:8_000_000+1},binding,{...head,ContentLength:8_000_000+1}),false);
});
test("public SQL includes immutable-size identity but retains all existing audience/safety gates",()=>{
 const s=fs.readFileSync(path.join(root,"backend/services/publicMediaAccess.js"),"utf8");
 for (const token of ["m.size_bytes,","media_delivery_reviews","media_safety_jobs","blocks b","normal_profiles np","m.public_delivery_approved_at IS NOT NULL"])
  assert(s.includes(token),`missing ${token}`);
});
test("public route HEAD-verifies the object, returns verified bytes, and never signs a URL",()=>{
 const s=fs.readFileSync(path.join(root,"backend/routes/media.js"),"utf8");
 const part=s.slice(s.indexOf('router.get("/public/:mediaId"'));
 const binding=part.indexOf("const binding = publicR2KeyBinding(media)");
 const head=part.indexOf("const head = await r2Storage.headObject({ kind, key })"); // current formatting
 const gate=part.indexOf("if (!publicR2HeadAttestation(media, binding, head))");
 const image=part.indexOf("approvedImageBytes = await getVerifiedPublicImage({");
 const video=part.indexOf("approvedVideo = await readVerifiedStoryRange({");
 const final=part.indexOf("const finalMedia = await findPublicMedia(");
 assert(binding>=0 && binding<head && head<gate && gate<image && image<video && video<final);
 assert(!part.includes('r2Storage.createSignedReadUrl('));
 assert(part.includes('process.env.BASUBASA_PUBLIC_R2_DELIVERY !== "1"'));
 assert(part.indexOf("const publicSafety = await pool.query(")<head);
});


test("public video safety gates require explicit empty flagged-frame evidence",()=>{
  for(const relative of ["backend/routes/media.js","backend/services/publicMediaAccess.js"]){
    const sql=fs.readFileSync(path.join(root,relative),"utf8");
    assert.match(sql,/jsonb_typeof\s*\(\s*j\.result_summary->'flagged_frame_numbers'\s*\)\s*=\s*'array'/,relative);
    assert.match(sql,/jsonb_array_length\s*\(\s*j\.result_summary->'flagged_frame_numbers'\s*\)\s*=\s*0/,relative);
    assert.doesNotMatch(sql,/flagged_frame_numbers'\s+IS NULL/,relative);
  }
});
