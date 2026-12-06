"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {publicR2FinalEligibility:eligible}=require("../backend/services/publicR2FinalEligibility");
const {publicR2KeyBinding:bind}=require("../backend/services/publicR2KeyBinding");
const id="1759441b-cdc9-4934-ae15-5347918e2071";
const base={id,object_key:`posts/images/${id}.webp`,size_bytes:"1234",mime_type:"image/webp",purpose:"post",media_type:"image",owner_is_private:false,image_scan_sha256:"a".repeat(64)};
const binding=bind(base);
test("unchanged still-eligible metadata passes final recheck",()=>{
 assert(eligible(base,{...base},binding));
});
test("rejected, missing, or malformed eligibility never signs",()=>{
 for(const bad of [null,undefined,false,{},[],{...base,id:null},{...base,object_key:"wrong"}]) assert.equal(eligible(base,bad,binding),false);
});
test("size, owner privacy, MIME, type and purpose changes deny after HEAD",()=>{
 for(const [field,value] of [["size_bytes","1235"],["image_scan_sha256","b".repeat(64)],["owner_is_private",true],["mime_type","video/mp4"],["media_type","video"],["purpose","avatar"],["id","1559441b-cdc9-4934-ae15-5347918e2071"]]) assert.equal(eligible(base,{...base,[field]:value},binding),false,field);
});
test("malformed or forged binding fails closed",()=>{
 for(const bad of [null,{}, {...binding,key:"other"},{...binding,kind:"reels"}]) assert.equal(eligible(base,{...base},bad),false);
});
test("actual public route rechecks eligibility after HEAD before signing",()=>{
 const s=fs.readFileSync(path.join(__dirname,"../backend/routes/media.js"),"utf8");
 const part=s.slice(s.indexOf('router.get("/public/:mediaId"'));
 const head=part.indexOf("const head = await r2Storage.headObject");
 const recheck=part.indexOf("const finalMedia = await findPublicMedia(");
 const guard=part.indexOf("if (!publicR2FinalEligibility(media, finalMedia, binding))");
 // Current contract: verified bytes are written only after the final eligibility guard; no URL is signed.
 const deliverAny=part.search(/if \(approvedImageBytes\) \{\r?\n/);
 assert(head>=0 && recheck>head && guard>recheck && deliverAny>guard);
 assert(!part.includes("createSignedReadUrl"));
 assert(part.includes('process.env.BASUBASA_PUBLIC_R2_DELIVERY !== "1"'));
});
