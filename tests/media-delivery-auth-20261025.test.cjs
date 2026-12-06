'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),crypto=require('node:crypto'),{Readable}=require('node:stream'),Module=require('node:module');
const root=path.resolve(__dirname,'..'),backend=path.join(root,'backend'),req=Module.createRequire(path.join(backend,'package.json'));
const express=req('express'),jwt=req('jsonwebtoken');
process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL='1';process.env.NODE_ENV='test';process.env.JWT_ACCESS_SECRET='synthetic-offline-only';process.env.BASUBASA_READ_CAPABILITY_KEY_HEX='11'.repeat(32);
const id=crypto.randomUUID(),owner=crypto.randomUUID(),session=crypto.randomUUID();
const original=Buffer.from('synthetic scanned image bytes');
const base={id,object_key:`avatars/${id}.webp`,mime_type:'image/webp',media_type:'image',purpose:'avatar',size_bytes:String(original.length),owner_is_private:false,image_scan_sha256:crypto.createHash('sha256').update(original).digest('hex')};
let lookup,readHook,sessionOk=true,calls=0,bad=false;
const account={account_type:'normal',status:'active',auth_version:0,email_verified_at:'2026-01-01'};
const db={query:async()=>({rowCount:1,rows:[{result:sessionOk?{outcome:'ok',account}:{outcome:'invalid'}}]})};
const head={ContentLength:original.length,ContentType:'image/webp',ETag:'"synthetic"'};
const storage={headObject:async()=>head,getObject:async a=>{assert.equal(a.ifMatch,head.ETag);if(readHook)await readHook();return {...head,Body:Readable.from([bad?Buffer.alloc(original.length):Buffer.from(original)])};},getObjectStream(){throw Error('RAW_STREAM_FORBIDDEN');}};
const load=Module._load;Module._load=function(name,parent){if(parent?.filename.startsWith(backend+path.sep)){
 if(name==='../db'||name==='./db')return db;
 if(name==='../services/r2Storage')return storage;
 if(name==='../services/publicMediaAccess')return {findPublicMedia:()=>lookup(),findAuthorizedMedia:(...a)=>lookup(...a)};
}return load.apply(this,arguments);};
const app=express();app.use('/media',require('../backend/routes/media'));app.use('/local',require('../backend/routes/localMediaAuth'));require('../backend/routes/stories');require('../backend/routes/highlights');req('pg'); // lazy route imports need interception through test lifetime
const token=jwt.sign({sub:owner,sessionId:session,authVersion:0},process.env.JWT_ACCESS_SECRET,{expiresIn:3600});
function reset(){calls=0;bad=false;readHook=null;sessionOk=true;lookup=()=>{calls++;return {...base};};}
let server,baseUrl;
test.before(async()=>{server=app.listen(0,'127.0.0.1');await require('node:events').once(server,'listening');baseUrl='http://127.0.0.1:'+server.address().port;});
function get(route='r2',method='get') {
 const headers={Authorization:'Bearer '+token};
 const result={set(k,v){headers[k]=v;return result;},then(resolve,reject){return fetch(baseUrl+'/media/'+route+'/'+id,{method,headers}).then(async r=>({status:r.status,headers:Object.fromEntries(r.headers),body:Buffer.from(await r.arrayBuffer())})).then(resolve,reject);}};return result;
}
for(const route of ['r2','private']){
 test(route+' verified bytes and no-store',async()=>{reset();const r=await get(route);assert.equal(r.status,200);assert.deepEqual(r.body,original);assert.match(r.headers['cache-control'],/no-store/);assert.equal(calls,2);});
 test(route+' denied initial policy sends no storage bytes',async()=>{reset();lookup=()=>null;assert.equal((await get(route)).status,404);});
 test(route+' changed policy after storage denies bytes',async()=>{reset();readHook=()=>{lookup=()=>null;};assert.equal((await get(route)).status,404);});
 test(route+' replaced bytes denied',async()=>{reset();bad=true;assert.equal((await get(route)).status,503);});
 test(route+' revoked session after storage denied',async()=>{reset();readHook=()=>{sessionOk=false;};assert.equal((await get(route)).status,404);});
 test(route+' HEAD rechecks policy',async()=>{reset();readHook=()=>{lookup=()=>null;};assert.equal((await get(route,'head')).status,404);});
 test(route+' verified image range',async()=>{reset();const r=await get(route).set('Range','bytes=1-3');assert.equal(r.status,206);assert.deepEqual(r.body,original.subarray(1,4));});
 test(route+' invalid range denied',async()=>{reset();assert.equal((await get(route).set('Range','bytes=999-1000')).status,416);});
}
test.after(()=>{Module._load=load;server?.close();});

test('local authorization uses shared scoped policy',async()=>{reset();let scope;lookup=(_id,_viewer,value)=>{scope=value;return {...base};};const r=await fetch(baseUrl+'/local/local-authorize',{headers:{'X-Basubasa-Original-URI':'/media/'+base.object_key}});assert.equal(r.status,204);assert.equal(scope,'local');});
test('local denied policy stays denied',async()=>{reset();lookup=()=>null;const r=await fetch(baseUrl+'/local/local-authorize',{headers:{'X-Basubasa-Original-URI':'/media/'+base.object_key}});assert.equal(r.status,403);});
process.on('exit',()=>require('fs').writeFileSync(path.join(root,'evidence/media-delivery-20261025/LOADED_MODULES.json'),JSON.stringify(Object.keys(require.cache).filter(p=>p.startsWith(backend+path.sep)).map(p=>path.relative(root,p).replaceAll('\\','/')),null,2)));
