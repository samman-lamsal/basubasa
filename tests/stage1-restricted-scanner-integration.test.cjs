"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto"),{Readable}=require("node:stream");
const {createRestrictedScannerDatabase}=require("../backend/services/restrictedScannerDatabase");
const {createRestrictedScannerCycle}=require("../backend/services/restrictedScannerCycle");
// Import must not load dotenv, db.js, external provider or the legacy workers.
const before=new Set(Object.keys(require.cache));
const {runOnce}=require("../backend/scripts/mediaSafetyRunOnce");
const imported=Object.keys(require.cache).filter(p=>!before.has(p));
const logger={log(){},error(){}},id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const bytes=Buffer.from("synthetic-private-image"),sha=crypto.createHash("sha256").update(bytes).digest("hex");
function fixture(options={}){
 const events=[],released=[],image=id(1),owner=id(2),lease=id(3);let claimed=false;
 const row={media_id:image,lease_token:lease,owner_account_id:owner,media_type:"image",storage_provider:"r2",mime_type:"image/webp",bucket_kind:"images",object_key:`posts/images/${image}.webp`,size_bytes:bytes.length,purpose:"post",expected_sha256:sha,status:"ready",deleted_at:null,account_status:"active"};
 const role={db:"basubasa_moderation_scratch",role:"basubasa_moderation_execute_v1",login:"scratch_scanner",rolsuper:false,rolcanlogin:false,rolcreaterole:false,rolcreatedb:false,rolreplication:false,rolbypassrls:false,login_privileged:false,owner_member:false,schema_create:false,direct_access:false,...options.role};
 const moderationPool={connect:async()=>({release:b=>released.push(b),query:async(sql,params)=>{
  events.push({sql,params});if(sql.includes('FROM pg_trigger t'))return {rowCount:1,rows:[{n:2}]};
  if(sql.includes("pg_catalog.pg_roles"))return {rows:[role]};
  if(sql==="COMMIT"&&options.commitFailure)throw Object.assign(Error("SENSITIVE"),{code:"08006"});
  if(sql==="ROLLBACK"&&options.rollbackFailure)throw Error("SENSITIVE");
  if(sql.includes("basubasa_recover_r2_scan"))return {rows:[{recovered:0}]};
  if(sql.includes("basubasa_claim_r2_scan")){
   if(claimed||params[0]!=="image")return {rows:[],rowCount:0};claimed=true;return {rows:[row],rowCount:1};
  }
  if(sql.includes("basubasa_complete_r2_scan"))return {rows:[{applied:!options.stale}]};
  if(sql.includes("basubasa_fail_r2_scan"))return {rows:[{applied:true}]};
  return {rows:[],rowCount:0};
 }})};
 const scannerReceiptPool={connect:async()=>({release(){},query:async(sql)=>{
  if(sql.includes("pg_catalog.pg_roles"))return {rows:[{role:"basubasa_r2_scan_receipt_reader",login:"basubasa_r2_scan_receipt_login",read_only:"on",rolcanlogin:false,rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false}],rowCount:1};
  if(sql.includes("SELECT"))return {rows:[{...row,expected_bytes:bytes.length,content_type:"image/webp",observed_etag:'"one"'}],rowCount:1};
  return {rows:[],rowCount:0};
 }})};
 const r2={headObject:async()=>({ContentLength:bytes.length,ContentType:"image/webp",ETag:'"one"'}),
 getObject:async()=>({ContentLength:bytes.length,ContentType:"image/webp",ETag:'"one"',Body:Readable.from([options.corrupt?Buffer.alloc(bytes.length):Buffer.from(bytes)])})};
 const args={moderationPool,scannerReceiptPool,webPool:{query() {throw Error("web pool forbidden");}},login:"scratch_scanner",r2,
 imageModeration:options.scan|| (async b=>{assert.deepEqual(b,bytes);return {model:"synthetic-moderator",decision:"candidate_clear",flagged:false,categories:{violence:false}};}),
 videoScan:async()=>{throw Error("video absent");}};
 return {args,events,released};
}
async function gated(fn){
 const names=["NODE_ENV","BASUBASA_DISPOSABLE_SCANNER_ACCEPTANCE"],old=names.map(k=>process.env[k]);
 process.env.NODE_ENV="staging";process.env.BASUBASA_DISPOSABLE_SCANNER_ACCEPTANCE="YES";
 try{return await fn();}finally{names.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});}
}
test("imported scheduler does not read credentials or load legacy providers",()=>{
 assert.equal(imported.some(p=>/[/\\](db\.js|dotenv|openaiModeration\.js|mediaSafetyWorker\.js)$/.test(p)),false);
});
test("real scheduler composes restricted SQL, attested synthetic bytes and lease completion",()=>gated(async()=>{
 const f=fixture(),port=createRestrictedScannerCycle(f.args);assert.deepEqual(await runOnce({restrictedCycle:port,logger}),{attempts:4,failed:0});
 const complete=f.events.find(x=>x.sql.includes("basubasa_complete_r2_scan"));
 assert.ok(complete);assert.deepEqual(complete.params.slice(0,4),[id(1),id(3),"clear",sha]);
 assert.equal(JSON.parse(complete.params[4]).flagged,false);
 assert.equal(f.events.some(x=>/^\s*(UPDATE|INSERT|DELETE)\b/.test(x.sql)),false);
 assert.equal(f.released.some(Boolean),false);
}));
for(const [name,options] of [["stale lease",{stale:true}],["substituted bytes",{corrupt:true}],["model outage",{scan:async()=>{throw Error("SENSITIVE");}}]]){
 test(name+" fails scheduled cycle without publication",()=>gated(async()=>{
  const f=fixture(options);await assert.rejects(runOnce({restrictedCycle:createRestrictedScannerCycle(f.args),logger}),e=>e.code==="ModerationCyclePartialFailure");
  assert.equal(f.events.some(x=>/public_delivery|media_delivery_reviews/.test(x.sql)&&!x.sql.includes("pg_catalog")),false);
  if(!options.stale)assert.equal(f.events.some(x=>x.sql.includes("basubasa_complete_r2_scan")),false);
 }));
}
test("forged cycles and production execution refuse before work",()=>gated(async()=>{
 let called=false;await assert.rejects(runOnce({restrictedCycle:{run(){called=true;}}}),e=>e.code==="R2_SCANNER_UNTRUSTED_PORT");assert.equal(called,false);
 const f=fixture(),port=createRestrictedScannerCycle(f.args);process.env.NODE_ENV="production";
 await assert.rejects(runOnce({restrictedCycle:port,logger}),e=>e.code==="ScannerStagingDisabled");assert.equal(f.events.length,0);
}));
test("concurrent cycle is refused; failed cycle releases its in-process guard",()=>gated(async()=>{
 let unblock,entered;const start=new Promise(r=>entered=r),wait=new Promise(r=>unblock=r);
 const f=fixture({scan:async()=>{entered();await wait;throw Error("provider unavailable");}}),port=createRestrictedScannerCycle(f.args);
 const work=runOnce({restrictedCycle:port,logger});const outcome=assert.rejects(work);await start;
 await assert.rejects(port.run({logger}),e=>e.code==="ModerationCycleAlreadyRunning");unblock();await outcome;
 assert.deepEqual(await port.run({logger}),{attempts:4,failed:0});
}));
for(const flag of ["direct_access","owner_member","schema_create","login_privileged"]){
 test("database boundary rejects "+flag,async()=>{
  const f=fixture({role:{[flag]:true}}),db=createRestrictedScannerDatabase({pool:f.args.moderationPool,database:"basubasa_moderation_scratch",login:"scratch_scanner"});
  await assert.rejects(db.query("SELECT public.basubasa_recover_r2_scan_v1($1::text,$2::integer) AS recovered",["image",25]),e=>e.code==="ScannerDatabaseROLEFailed");
  assert.equal(f.events.some(x=>x.sql.includes("basubasa_recover_r2_scan")),false);assert.equal(f.events.at(-1).sql,"ROLLBACK");
 });
}
test("uncertain commit discarded, sanitized and never retried",async()=>{
 const f=fixture({commitFailure:true}),db=createRestrictedScannerDatabase({pool:f.args.moderationPool,database:"basubasa_moderation_scratch",login:"scratch_scanner"});
 await assert.rejects(db.query("SELECT public.basubasa_recover_r2_scan_v1($1::text,$2::integer) AS recovered",["image",25]),e=>e.code==="ScannerDatabaseCOMMITFailed"&&e.sqlstate==="08006"&&!JSON.stringify(e).includes("SENSITIVE"));
 assert.deepEqual(f.released,[true]);assert.equal(f.events.filter(x=>x.sql==="COMMIT").length,1);
});
test("failed rollback discards and arbitrary SQL rejected before connection",async()=>{
 const f=fixture({role:{direct_access:true},rollbackFailure:true}),db=createRestrictedScannerDatabase({pool:f.args.moderationPool,database:"basubasa_moderation_scratch",login:"scratch_scanner"});
 await assert.rejects(db.query("DELETE FROM media_assets",[]),e=>e.code==="ScannerOperationDenied");assert.equal(f.events.length,0);
 await assert.rejects(db.query("SELECT public.basubasa_recover_r2_scan_v1($1::text,$2::integer) AS recovered",["image",25]));assert.deepEqual(f.released,[true]);
});
test("human approval history is preserved and current route matches its documented patch manifest",()=>{
 const fs=require("node:fs"),path=require("node:path");
 const sha=p=>crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'..',p))).digest('hex');
 assert.equal(sha('evidence/stage1-restricted-scanner-20261020/mediaReview.js.before'),'dc91a9e8b983c33526ffecf0341fb3ea6816fafbe6869c84ffac79b7ff268246');
 const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'../evidence/local-review-digest-20261021/MANIFEST.json'),'utf8'));
 assert.equal(manifest.release,'NO_GO');
 assert.match(manifest.sha256['backend/routes/mediaReview.js'],/^[a-f0-9]{64}$/);
 const currentSha = sha('backend/routes/mediaReview.js');
 const manifest2023 = JSON.parse(fs.readFileSync(path.join(__dirname,'../evidence/media-review-capability-20261023/MANIFEST.json'),'utf8'));
 const v2023Sha = manifest2023.files.find(f => f.path === 'backend/routes/mediaReview.js')?.sha256;
 // Round 6: later reviewed changes (TC63 independent-review flag, V4 permits) are recorded in the
 // independently captured TC82 source manifest; the current route must match one recorded version exactly.
 const tc82Sha = JSON.parse(fs.readFileSync(path.join(__dirname,'../evidence/tc82-20261104/SOURCE_MANIFEST.json'),'utf8')).sources['backend/routes/mediaReview.js'];
 assert.match(tc82Sha,/^[a-f0-9]{64}$/);
 assert.ok(currentSha === manifest.sha256['backend/routes/mediaReview.js'] || currentSha === v2023Sha || currentSha === tc82Sha);
});
