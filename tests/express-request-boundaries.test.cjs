'use strict';
// Actual Express/router/body-parser; no listen(), sockets, database or HTTP client.
// CORS, Helmet and rate limiting are NOT validated by this suite.
const test=require('node:test');
const assert=require('node:assert/strict');
const {Duplex}=require('node:stream');
const {IncomingMessage,ServerResponse}=require('node:http');
const express=require('../../phase2d17-integrated-review/test-dependencies/node_modules/express');
const {createApp}=require('../backend/app');

function fixture(){
    let reached=0;
    const pass=()=> (_req,_res,next)=>next();
    const app=createApp({environment:'production',express,helmet:pass,cors:pass,rateLimit:pass,
        pool:{query(){assert.fail('Database access forbidden');}},
        loadRoute(name){
            const router=express.Router();
            if(name==='reports')router.post('/',(req,res)=>{reached++;res.json({success:true});});
            if(name==='posts')router.get('/',(_req,res)=>{reached++;res.json({success:true});});
            if(name==='auth')router.post('/login',(_req,res)=>{reached++;res.status(401).json({success:false});});
            if(name==='storyReports')return {publicRouter:router,moderatorRouter:router};
            return router;
        }});
    return {app,reached:()=>reached};
}
async function request(app,{url,method='GET',body,headers={}}){
    const chunks=[];
    const socket=new Duplex({read(){},write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();}});
    const req=new IncomingMessage(socket);
    req.method=method;req.url=url;req.httpVersionMajor=1;req.httpVersionMinor=1;
    req.httpVersion='1.1';req.headers={host:'offline.invalid',connection:'close',...headers};
    if(body!==undefined){req.headers['content-type']='application/json';req.headers['content-length']=String(Buffer.byteLength(body));}
    const res=new ServerResponse(req);res.assignSocket(socket);
    try{
        await new Promise((resolve,reject)=>{
            res.once('finish',resolve);res.once('error',reject);
            app.handle(req,res,reject);
            if(body!==undefined)req.push(Buffer.from(body));
            req.push(null);
        });
        return {status:res.statusCode,headers:res.getHeaders(),wire:Buffer.concat(chunks).toString('utf8')};
    }finally{req.destroy();socket.destroy();}
}
function privateResponse(result){assert.match(result.headers['cache-control'],/\bno-store\b/);}

test('actual Express dependency is the existing pinned version',()=>{
    const info=require('../../phase2d17-integrated-review/test-dependencies/node_modules/express/package.json');
    assert.equal(info.version,'5.2.1');
});
test('actual Express API mount covers case and trailing slash variants',async()=>{
    for(const url of ['/api/posts','/API/POSTS/']){
        const f=fixture();const r=await request(f.app,{url});
        assert.equal(r.status,200);privateResponse(r);assert.equal(f.reached(),1);
    }
});
test('actual parser rejects malformed JSON without echoing private body text',async()=>{
    const f=fixture();const r=await request(f.app,{url:'/api/reports',method:'POST',body:'{"SYNTHETIC_PRIVATE_MARKER":'});
    assert.equal(r.status,400);privateResponse(r);assert.equal(f.reached(),0);
    assert.ok(!r.wire.includes('SYNTHETIC_PRIVATE_MARKER'));assert.ok(r.wire.includes('Invalid request'));
});
test('actual parser enforces existing 1mb cap before business handlers',async()=>{
    const f=fixture();const r=await request(f.app,{url:'/api/reports',method:'POST',body:JSON.stringify({reason:'x'.repeat(1024*1024)})});
    assert.equal(r.status,413);privateResponse(r);assert.equal(f.reached(),0);
});
test('report guard rejects missing and array bodies under actual Express',async()=>{
    for(const body of [undefined,'[]']){
        const f=fixture();const r=await request(f.app,{url:'/API/REPORTS/',method:'POST',body});
        assert.equal(r.status,400);privateResponse(r);assert.equal(f.reached(),0);
    }
});
test('object report reaches the synthetic handler through actual parser',async()=>{
    const f=fixture();const r=await request(f.app,{url:'/api/reports',method:'POST',body:'{"reason":"synthetic"}'});
    assert.equal(r.status,200);privateResponse(r);assert.equal(f.reached(),1);
});
test('malformed feed cursor is rejected by integrated middleware before handler',async()=>{
    const f=fixture();const r=await request(f.app,{url:'/api/posts?cursor=invalid'});
    assert.equal(r.status,400);privateResponse(r);assert.equal(f.reached(),0);
});
test('API 401 and unknown route 404 responses carry no-store',async()=>{
    const f=fixture();
    const unauthorized=await request(f.app,{url:'/api/auth/login',method:'POST',body:'{}'});
    assert.equal(unauthorized.status,401);privateResponse(unauthorized);
    const missing=await request(f.app,{url:'/api/unknown'});
    assert.equal(missing.status,404);privateResponse(missing);
});
