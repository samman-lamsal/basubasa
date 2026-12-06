'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {EventEmitter}=require('node:events');
const root=path.resolve(__dirname,'..');
const {loadApplication}=require('../tools/integrated-evidence-review-20261029/application.cjs');
const boundary=require('../tools/integrated-evidence-review-20261029/scanner-publication-boundary.cjs');
const transport=require('../tools/integrated-evidence-review-20261029/public-media-private-http.cjs');
const manifest=require('../tools/integrated-evidence-review-20261029/execution-manifest.json');
const pins=Object.fromEntries(Object.keys(manifest.sources).filter(p=>/\.(js|cjs)$/.test(p)).map(p=>[p,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,p))).digest('hex')]));
for(const name of fs.readdirSync(path.join(root,'review_proposals')).filter(p=>/\.(js|cjs)$/.test(p))){const rel='review_proposals/'+name;pins[rel]=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,rel))).digest('hex');}
function application(){return loadApplication(root,{connect:async()=>{throw Error('NO_DB');},query:async()=>{throw Error('NO_DB');}},{pins,publicMedia:true});}
test('actual public router mounted, release switch closed, GET and HEAD deny without I/O',async()=>{
 const app=application();assert.equal(app.publicMediaMounted,true);
 assert.ok(app.loaded().includes('backend/routes/media.js'));
 assert.ok(app.loaded().includes('backend/services/publicMediaAccess.js'));
 const router=app.load('backend/routes/media.js');
 const route=router.stack.find(l=>l.route?.path==='/public/:mediaId').route;
 assert.equal(route.methods.get,true);
 for(const method of ['GET','HEAD']){
  const res=new EventEmitter();res.headers={};res.set=(k,v)=>{typeof k==='object'?Object.assign(res.headers,k):res.headers[k]=v;return res;};res.status=n=>{res.statusCode=n;return res;};res.json=b=>{res.body=b;return res;};
  await route.stack.at(-1).handle({method,params:{mediaId:'00000000-0000-4000-8000-000000000001'}},res);
  assert.equal(res.statusCode,404);assert.equal(res.body.error,'Media not found');assert.equal(app.providerAttempts(),0);
 }
});
test('unavailable endpoint, fake JSON success and redirects cannot establish baseline',()=>{
 for(const status of [404,302,307,503])assert.throws(()=>boundary.inspectHttpAllow({status,headers:{location:'https://invalid.example'},responseBytes:1},'GET'));
 assert.throws(()=>boundary.inspectHttpAllow({status:200,headers:{'content-type':'application/json'},responseBytes:2},'GET'));
 assert.throws(()=>boundary.inspectHttpAllow({status:200,headers:{'content-type':'image/webp'},responseBytes:0},'GET'));
 assert.throws(()=>boundary.inspectHttpAllow({status:200,headers:{'content-type':'image/webp'},responseBytes:1},'HEAD'));
});
test('denial rejects media bytes and redirect headers',()=>{
 assert.throws(()=>boundary.inspectHttpDeny({status:404,headers:{'content-type':'image/webp'},body:Buffer.from([0,255])},'GET'));
 assert.throws(()=>boundary.inspectHttpDeny({status:404,headers:{location:'https://invalid.example'},body:Buffer.alloc(0)},'HEAD'));
});
test('real Unix transport requires verified socket; no TCP fallback',async()=>{
 const request=transport.createMediaRequest({socketPath:__filename,mountPath:'/api/media'});
 await assert.rejects(request({method:'GET',mediaId:'00000000-0000-4000-8000-000000000001'}),/NOT_UNIX_SOCKET/);
});
test('actual final eligibility rejects absent/rebound media and changed scan digest',()=>{
 const app=application(),check=app.load('backend/services/publicR2FinalEligibility.js').publicR2FinalEligibility;
 const id='00000000-0000-4000-8000-000000000001';
 const media={id,object_key:'posts/images/'+id+'.webp',size_bytes:4,mime_type:'image/webp',purpose:'post',media_type:'image',owner_is_private:false,image_scan_sha256:'a'.repeat(64)};
 const binding={kind:'images',key:media.object_key};
 assert.equal(check(media,media,binding),true);
 assert.equal(check(media,null,binding),false);
 assert.equal(check(media,{...media,image_scan_sha256:'b'.repeat(64)},binding),false);
 assert.equal(check(media,{...media,object_key:'avatars/'+id+'.webp'},binding),false);
});
test('source-loaded bounded reader has abort support and times out fail-closed',async()=>{
 const app=application();const {boundedR2ReviewRead}=app.load('backend/services/boundedR2ReviewRead.js');
 let signal;
 await assert.rejects(boundedR2ReviewRead({headObject:async a=>{signal=a.abortSignal;return new Promise(()=>{});},getObject:async()=>{throw Error('UNEXPECTED_GET');}},port=>port.headObject({}),5),{code:'R2_REVIEW_READ_UNAVAILABLE'});
 assert.equal(signal.aborted,true);assert.equal(app.providerAttempts(),0);
});
test('actual scanner operation disposes uncertain COMMIT and never retries or rolls back',async()=>{
 const {operation}=require('../tools/integrated-evidence-review-20261029/scanner-service-bindings.cjs');
 const events=[];let disposed=0;
 const client={query:async sql=>{events.push(sql);if(sql==='COMMIT')throw Object.assign(Error('connection lost'),{code:'08006'});return {rowCount:1};},end:async()=>{disposed++;}};
 await assert.rejects(operation(async()=>{},'image',{job:{},media:{}},[])({scanner:client}),{code:'SCANNER_COMMIT_OUTCOME_UNCERTAIN'});
 assert.deepEqual(events,['BEGIN','COMMIT']);assert.equal(disposed,1);
});
test('genuine mounted router over private Unix HTTP denies GET and HEAD with flags OFF', {skip:process.platform==='win32'?'Private Unix-socket HTTP execution requires the authorized Linux lab; no TCP/named-pipe substitute.':false},async()=>{
 const os=require('node:os');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-media-http-'));fs.chmodSync(dir,0o700);
 let http;
 try{
  const app=application();http=await require('../tools/integrated-evidence-review-20261029/application.cjs').listen(app,path.join(dir,'http.sock'),{});
  for(const method of ['GET','HEAD']){
   const response=await http.mediaRequest({method,mediaId:'00000000-0000-4000-8000-000000000001'});
   boundary.inspectHttpDeny(response,method);assert.throws(()=>boundary.inspectHttpAllow(response,method));
  }
  assert.equal(app.providerAttempts(),0);
 }finally{if(http)await http.close();fs.rmSync(dir,{recursive:true,force:true});}
});
