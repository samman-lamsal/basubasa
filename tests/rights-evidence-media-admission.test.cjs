"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {admitRightsEvidenceMedia}=require("../backend/services/rightsEvidenceAdmission");
const A="11111111-1111-4111-8111-111111111111";
const B="22222222-2222-4222-8222-222222222222";
const source=name=>fs.readFileSync(path.join(__dirname,"../backend/routes",name),"utf8");
function client({rows,queue=0}={}) {
 const calls=[];
 return {calls,async query(sql,params){
   calls.push({sql,params});
   if(calls.length===1) return {rowCount:(rows||[{id:A,deleted_at:null}]).length,rows:rows||[{id:A,deleted_at:null}]};
   return {rowCount:queue,rows:queue?[{media_id:A}]:[]};
 }};
}
test("zero referenced media IDs needs no extra queries",async()=>{
 const c=client();assert.deepEqual(await admitRightsEvidenceMedia(c,[]),{allowed:true});
 assert.equal(c.calls.length,0);
});
test("refuses invalid inputs before touching SQL",async()=>{
 const c=client();
 await assert.rejects(admitRightsEvidenceMedia(c,["bad"]),TypeError);
 await assert.rejects(admitRightsEvidenceMedia(c,"not array"),TypeError);
 assert.equal(c.calls.length,0);
});
test("locks sorted distinct UUIDs and checks cleanup on same client",async()=>{
 const c=client({rows:[{id:A,deleted_at:null},{id:B,deleted_at:null}]});
 assert.deepEqual(await admitRightsEvidenceMedia(c,[B,A,B]),{allowed:true});
 assert.deepEqual(c.calls[0].params,[[A,B]]);
 assert.deepEqual(c.calls[1].params,[[A,B]]);
 assert.match(c.calls[0].sql,/ORDER BY id\s+FOR SHARE/);
 assert.match(c.calls[1].sql,/tombstoned.*retry.*complete/s);
});
test("missing media fails before checking queue",async()=>{
 const c=client({rows:[]});
 assert.equal((await admitRightsEvidenceMedia(c,[A])).reason,"MEDIA_NOT_RETAINABLE");
 assert.equal(c.calls.length,1);
});
test("deleted media fails before checking queue",async()=>{
 const c=client({rows:[{id:A,deleted_at:new Date()}]});
 assert.equal((await admitRightsEvidenceMedia(c,[A])).allowed,false);
 assert.equal(c.calls.length,1);
});
test("cleanup advanced denies even when row exists",async()=>{
 const c=client({queue:1});
 assert.deepEqual(await admitRightsEvidenceMedia(c,[A]),{allowed:false,reason:"MEDIA_CLEANUP_ALREADY_ADVANCED"});
 assert.equal(c.calls.length,2);
});
test("SQL failure propagates for transactional rollback",async()=>{
 const e=new Error("lock timeout");
 await assert.rejects(admitRightsEvidenceMedia({query:async()=>{throw e;}},[A]),err=>err===e);
});
test("copyright notice checks evidence media before case insert",()=>{
 const s=source("copyright.js");
 assert.match(s,/const admission=await admitRightsEvidenceMedia\(client,mediaIds\)/);
 assert.ok(s.indexOf("const admission=await admitRightsEvidenceMedia")<s.indexOf("INSERT INTO public.basubasa_copyright_cases"));
});
test("audio open checks source media before case insert",()=>{
 const s=source("reelAudioRights.js");
 assert.match(s,/const admission=await admitRightsEvidenceMedia\(client,\[reel.video_media_id\]\)/);
 assert.ok(s.indexOf("const admission=await admitRightsEvidenceMedia")<s.indexOf("INSERT INTO public.basubasa_reel_audio_cases"));
});
