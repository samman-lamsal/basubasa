"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const FILE = path.join(__dirname, "../backend/services/openaiModeration.js");
const IMAGE_WORKER = path.join(__dirname, "../backend/services/mediaSafetyWorker.js");
const VIDEO_WORKER = path.join(__dirname, "../backend/services/mediaSafetyVideoWorker.js");
const REQUIRED = [
 "harassment", "harassment/threatening", "hate", "hate/threatening",
 "illicit", "illicit/violent", "self-harm", "self-harm/intent",
 "self-harm/instructions", "sexual", "sexual/minors", "violence", "violence/graphic"
];
const categories = () => Object.fromEntries(REQUIRED.map(name => [name, false]));
function response({flagged = false, cats = categories(), model = "omni-moderation-latest"} = {}) {
 return {model,results:[{flagged,categories:cats,category_scores:{}}]};
}
function load() {
 let reserved = 0;
 const code = fs.readFileSync(FILE,"utf8");
 const m = new Module(FILE, module);
 m.filename = FILE;
 m.paths = Module._nodeModulePaths(path.dirname(FILE));
 const original = m.require.bind(m);
 m.require = spec => {
   if(spec === "./moderationQuota") return {reserveModerationRequest: async()=>{reserved++;}};
   if(spec === "node:fs") return {readFileSync:()=>"BASUBASA_OPENAI_MODERATION_API_KEY=sk-FAKEKEYFOROFFLINETESTING000000"};
   return original(spec);
 };
 m._compile(code, FILE);
 return {api:m.exports,reserved:()=>reserved};
}
async function simulate(data, options={}) {
 const {api,reserved}=load();
 let requests=0;
 const answer=()=>({ok: options.ok ?? true, status: 503, json:async()=>data});
 const fetchImpl=async (url,config)=>{
   requests++;
   assert.equal(url,"https://api.openai.com/v1/moderations");
   assert.equal(config.method,"POST");
   assert.equal(config.redirect,"error");
   assert.match(config.headers.Authorization,/^Bearer sk-FAKEKEY/);
   return answer();
 };
 const scan=()=>api.moderateText("offline simulated moderation sample",{fetchImpl});
 return {scan,reserved,requests:()=>requests,api,fetchImpl};
}

test("complete all-clear provider response may become candidate_clear",async()=>{
 const s=await simulate(response());
 assert.equal((await s.scan()).decision,"candidate_clear");
 assert.equal(s.reserved(),1);assert.equal(s.requests(),1);
});
test("sexual and child-safety categories are held even when flagged false",async()=>{
 for(const category of ["sexual", "sexual/minors", "violence/graphic", "self-harm/instructions"]){
   const cats=categories();cats[category]=true;
   const s=await simulate(response({cats}));
   assert.equal((await s.scan()).decision,"review",category);
 }
});
test("flagged true remains review even if every category is false",async()=>{
 const s=await simulate(response({flagged:true}));
 assert.equal((await s.scan()).decision,"review");
});
test("empty or missing categories never clear",async()=>{
 for(const cats of [{},null,[],"safe"]){
   const s=await simulate(response({cats}));
   await assert.rejects(s.scan,/Invalid moderation response/);
 }
});
test("omitting any required moderation category fails closed",async()=>{
 for(const missing of ["sexual", "sexual/minors", "hate", "illicit/violent", "violence/graphic"]){
   const cats=categories();delete cats[missing];
   const s=await simulate(response({cats}));
   await assert.rejects(s.scan,/Invalid moderation response/,missing);
 }
});
test("null/string/number category flags cannot be misread as false",async()=>{
 for(const value of [null,"false",0,1,{},[]]){
   const cats=categories();cats.sexual=value;
   const s=await simulate(response({cats}));
   await assert.rejects(s.scan,/Invalid moderation response/);
 }
});
test("malformed future categories cannot silently downgrade moderation",async()=>{
 const cats=categories();cats["future-category"]="not-sure";
 const s=await simulate(response({cats}));
 await assert.rejects(s.scan,/Invalid moderation response/);
});
test("future extra boolean categories remain compatible and can trigger review",async()=>{
 const cats=categories();cats["future-category"]=true;
 const s=await simulate(response({cats}));
 assert.equal((await s.scan()).decision,"review");
});
test("provider envelope, result count, model and flagged type are validated",async()=>{
 for(const data of [null, {}, {model:"omni-moderation-latest",results:[]},
   {...response(),model:""}, {...response(),results:[response().results[0],response().results[0]]},
   response({flagged:"false"})]){
   const s=await simulate(data);
   await assert.rejects(s.scan,/Invalid moderation response/);
 }
});
test("provider HTTP errors never produce candidate_clear",async()=>{
 const s=await simulate(response(),{ok:false});
 await assert.rejects(s.scan,/Moderation service HTTP 503/);
});
test("image scan uses the same strict validation without real API or storage",async()=>{
 const s=await simulate(response({cats:{...categories(),sexual:null}}));
 const webp=Buffer.alloc(16);
 webp.write("RIFF",0,"ascii");webp.write("WEBP",8,"ascii");
 await assert.rejects(s.api.moderateImageBuffer(webp,"image/webp",{fetchImpl:s.fetchImpl}),/Invalid moderation response/);
 assert.equal(s.reserved(),1);
});
test("both image and video workers consume the shared strict moderation function",()=>{
 for(const file of [IMAGE_WORKER,VIDEO_WORKER]){
   const src=fs.readFileSync(file,"utf8");
   assert.match(src,/moderateImageBuffer/);
   assert.match(src,/require\("\.\/openaiModeration"\)/);
 }
});
