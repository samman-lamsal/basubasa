'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {record,logError}=require('../backend/services/safeErrorLog');
const handle=require('../backend/middleware/safeErrorHandler');
const SECRET='SYNTHETIC_PRIVATE_VALUE_DO_NOT_EMIT';
function capture(work){const old=console.error;const logs=[];
 console.error=(...args)=>logs.push(args);try{return {result:work(),logs};}finally{console.error=old;}}
function response(){return {headers:{},headersSent:false,
 set(k,v){this.headers[k]=v;return this;},status(v){this.statusCode=v;return this;},
 json(v){this.body=v;return this;}};}
test('logger never serializes secret messages stacks causes requests or SQL details',()=>{
 const error=Object.assign(new Error(SECRET),{code:'23505',detail:SECRET,query:SECRET,parameters:[SECRET],cause:{secret:SECRET}});
 const {logs}=capture(()=>logError('api.posts','label '+SECRET,error,{headers:{authorization:SECRET}}));
 assert.equal(logs.length,1);assert.equal(logs[0].length,1);
 assert.deepEqual(JSON.parse(logs[0][0]),{level:'error',event:'api.posts',category:'23505'});
 assert.ok(!JSON.stringify(logs).includes(SECRET));
});
test('untrusted event and error codes cannot enter log output',()=>{
 assert.deepEqual(record(SECRET,[{code:SECRET,name:SECRET}]),
  {level:'error',event:'api.unhandled',category:'unclassified'});
});
test('logging does not invoke getters or serialization hooks',()=>{
 let calls=0;const hostile={get code(){calls++;throw Error(SECRET);},toJSON(){calls++;throw Error(SECRET);}};
 capture(()=>logError('api.auth',hostile));assert.equal(calls,0);
});
test('hostile proxy and unavailable sink cannot mask application error handling',()=>{
 const proxy=new Proxy({}, {getOwnPropertyDescriptor(){throw Error(SECRET);}});
 assert.equal(record('api.auth',[proxy]).category,'unclassified');
 const old=console.error;console.error=()=>{throw Error('sink unavailable');};
 try{assert.doesNotThrow(()=>logError('api.health',{code:'42501'}));}finally{console.error=old;}
});
for(const status of [400,401,403,404,409,413,429,500,503,599])test(`HTTP ${status} never returns raw exception details`,()=>{
 const res=response();const error=Object.assign(Error(SECRET),{status,code:SECRET});
 const {logs}=capture(()=>handle(error,{},res,()=>assert.fail('unexpected next')));
 assert.equal(res.statusCode,status);assert.equal(res.body.success,false);
 assert.equal(res.headers['Cache-Control'],'no-store');
 assert.ok(!JSON.stringify([logs,res.body]).includes(SECRET));
});
test('CORS denial retains its existing public response',()=>{
 const res=response();capture(()=>handle({status:403,code:'CORS_ORIGIN_DENIED',message:SECRET},{},res,()=>{}));
 assert.deepEqual(res.body,{success:false,error:'Origin not allowed'});
});
test('invalid status and getter status fall back to 500',()=>{
 for(const error of [{status:'400'},{status:200},{get status(){throw Error(SECRET);}},null]){
  const res=response();capture(()=>handle(error,{},res,()=>{}));assert.equal(res.statusCode,500);
 }
});
test('already-sent response forwards only a sanitized error without a second body',()=>{
 const res=response();res.headersSent=true;let forwarded;
 capture(()=>handle(Object.assign(Error(SECRET),{cause:SECRET}),{},res,e=>{forwarded=e;}));
 assert.equal(res.body,undefined);assert.ok(forwarded instanceof Error);
 assert.ok(!forwarded.stack.includes(SECRET));assert.equal(forwarded.cause,undefined);
});

test('prototype status data is supported without invoking inherited accessors',()=>{
 const inherited=Object.create({status:413});inherited.message=SECRET;
 const res=response();capture(()=>handle(inherited,{},res,()=>{}));
 assert.equal(res.statusCode,413);assert.equal(res.body.error,'Request body too large');
 let calls=0;const hostile=Object.create({get status(){calls++;throw Error(SECRET);}});
 const denied=response();capture(()=>handle(hostile,{},denied,()=>{}));
 assert.equal(denied.statusCode,500);assert.equal(calls,0);
});
test('invalid own status, throwing prototypes and cyclic proxies fail closed',()=>{
 const shadow=Object.assign(Object.create({status:413}),{status:'413'});
 const throws=new Proxy({}, {getPrototypeOf(){throw Error(SECRET);}});
 let cycle;cycle=new Proxy({}, {getPrototypeOf(){return cycle;}});
 for(const error of [shadow,throws,cycle]){
  const res=response();capture(()=>handle(error,{},res,()=>{}));
  assert.equal(res.statusCode,500);assert.ok(!JSON.stringify(res.body).includes(SECRET));
 }
});
test('edited source parses and selected boundaries no longer log raw errors',()=>{
 const root=path.resolve(__dirname,'..');
 for(const rel of ['backend/server.js','backend/app.js','backend/middleware/auth.js','backend/routes/posts.js',
  'backend/routes/search.js','backend/routes/reels.js','backend/middleware/safeErrorHandler.js','backend/services/safeErrorLog.js']){
  const source=fs.readFileSync(path.join(root,rel),'utf8');new vm.Script(source,{filename:rel});
  if(!rel.endsWith('safeErrorLog.js'))assert.doesNotMatch(source,/console\.error\(/);
 }
 const server=fs.readFileSync(path.join(root,'backend/app.js'),'utf8');
 assert.ok(server.indexOf('app.use(safeErrorHandler)')>server.indexOf('app.use("/api/auth", authRoutes)'));
});
test('all existing admission limiters precede JSON parsing and route handlers',()=>{
 const server=fs.readFileSync(path.join(__dirname,'../backend/app.js'),'utf8');
 const parser=server.indexOf('app.use(express.json({ limit: "1mb" }))');
 assert.ok(parser>0);
 for(const entry of ['app.use("/api", apiLimiter)',
  'app.use("/api/auth/login", authLimiter)',
  'app.use("/api/auth/register", signupLimiter)',
  'app.use("/api/auth/resend-verification", mailRequestLimiter)',
  'app.use("/api/auth/forgot-password", mailRequestLimiter)']){
  assert.ok(server.indexOf(entry)>=0 && server.indexOf(entry)<parser,entry);
 }
 assert.ok(parser<server.indexOf('app.use("/api/auth", authRoutes)'));
});
