"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.resolve(__dirname, "..");
const policy = require("../services/accessTokenPolicy");
const sessionGuard = require("../services/sessionTokenGuard");
const suspension = require("../services/suspension");
const identity = require("../services/postIdentity");
const gates = require("../services/identitySchemaReadiness");
const accountId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
function source(relative) {
    let file=root;
    assert.equal(fs.lstatSync(root).isSymbolicLink(),false);
    for (const part of relative.split("/")) {
        assert.ok(part && part!=="." && part!=="..");
        file=path.join(file,part);
        assert.equal(fs.lstatSync(file).isSymbolicLink(),false);
    }
    return fs.readFileSync(file,"utf8");
}
function load(relative,deps) {
    const module={exports:{}};
    vm.runInNewContext(source(relative),{module,Buffer,URL,
        process:{env:{JWT_ACCESS_SECRET:"synthetic-offline-placeholder"}},
        console:{error(){}},require(name){
            assert.ok(Object.hasOwn(deps,name),`Unexpected dependency: ${name}`);
            return deps[name];
        }},{filename:relative});
    return module.exports;
}
function fixture(options={}) {
    const calls=[];
    const payload=Object.hasOwn(options,"payload") ? options.payload :
        {sub:accountId,authVersion:2,sessionId,exp:4000000000,accountType:"anonymous"};
    const account={account_type:"normal",status:"active",auth_version:2,email_verified_at:"synthetic",...options.account};
    const db={async query(sql,args){
        calls.push({sql,args});
        if(options.dbError) throw Error("synthetic query error");
        if(/FROM sessions/.test(sql)) return {rowCount:1,rows:[{active:options.sessionActive!==false}]};
        if(/UPDATE accounts/.test(sql)) return options.expiredSuspension
            ? {rowCount:1,rows:[{status:"active",suspended_until:null}]} : {rowCount:0,rows:[]};
        if(/SELECT status/.test(sql)) return {rowCount:1,rows:[{status:options.recheckStatus || account.status}]};
        return options.missing ? {rowCount:0,rows:[]} : {rowCount:1,rows:[account]};
    },async connect(){throw Error("Unexpected writer/database connection");}};
    const verifyCalls=[];
    const jwt={verify(token,key,opts){
        verifyCalls.push({token,key,opts});
        if(options.jwtError) {const e=Error("synthetic JWT failure");e.name=options.jwtError;throw e;}
        return payload;
    }};
    const deps={jsonwebtoken:jwt,"../db":db,"../services/accessTokenPolicy":policy,
        "../services/suspension":suspension,"../services/sessionTokenGuard":sessionGuard};
    return {calls,verifyCalls,db,
        auth:load("middleware/auth.js",deps),optional:load("middleware/optionalAuth.js",deps),
        unrestricted:load("middleware/requireUnrestricted.js",deps)};
}
function response(){return {code:200,ended:false,status(c){this.code=c;return this;},json(v){this.body=v;this.ended=true;return this;}};}
function request(header="Bearer synthetic-token"){
    return {headers:{authorization:header},user:{id:"stale-identity"},body:{content:"hello"},params:{reelId:accountId},query:{}};
}
async function invoke(middleware,req=request()){
    const res=response();let next=0;
    await middleware(req,res,()=>{next++;});
    return {req,res,next};
}

test("both readiness gates remain false; the mixed-mode source fence is retained",()=>{
    assert.equal(gates.IDENTITY_SCHEMA_READY,false);
    assert.equal(gates.IDENTITY_WRITERS_READY,false);
    assert.match(source("routes/posts.js"),/Mixed-mode posting is not enabled/);
});
test("required auth rejects missing or malformed headers before JWT/database work",async()=>{
    for(const header of [null,undefined,"",[],{},"Basic x","Bearer ","Bearer x y","Bearer x\n"]){
        const f=fixture();const req=request(null);req.headers.authorization=header;
        const r=await invoke(f.auth,req);
        assert.equal(r.res.code,401);assert.equal(r.next,0);assert.equal(req.user,null);
        assert.equal(f.calls.length,0);assert.equal(f.verifyCalls.length,0);
    }
});
test("optional missing auth clears identity; malformed provided auth is rejected",async()=>{
    const f=fixture();const r=await invoke(f.optional,request(null));
    assert.equal(r.next,1);assert.equal(r.req.user,null);assert.equal(f.calls.length,0);
    for(const header of ["",[],"Bearer x y","Bearer x\n"]){
        const bad=await invoke(f.optional,request(header));assert.equal(bad.res.code,401);assert.equal(bad.req.user,null);
    }
});
test("JWT verification explicitly pins HS256 and errors do not reach database",async()=>{
    for(const method of ["auth","optional"]){
        for(const name of ["JsonWebTokenError","TokenExpiredError","NotBeforeError"]){
            const f=fixture({jwtError:name});const r=await invoke(f[method]);
            assert.equal(r.res.code,401);assert.equal(r.next,0);assert.equal(f.calls.length,0);
            assert.deepEqual(Array.from(f.verifyCalls[0].opts.algorithms),["HS256"]);
        }
    }
});
test("malformed subject/version/expiry/session claims fail before database access",async()=>{
    const good={sub:accountId,authVersion:2,sessionId,exp:4000000000};
    const invalid=[null,"string",[],{}, {...good,sub:"not-a-uuid"},{...good,sub:accountId+"\n"},
        {...good,authVersion:"2"},{...good,authVersion:-1},{...good,authVersion:1.5},
        {...good,exp:undefined},{...good,exp:NaN},{...good,sessionId:null},{...good,sessionId:"bad"}];
    for(const payload of invalid)for(const method of ["auth","optional"]){
        const f=fixture({payload});const r=await invoke(f[method]);
        assert.equal(r.res.code,401);assert.equal(f.calls.length,0);assert.equal(r.req.user,null);
    }
});
test("account type comes from database, never the JWT accountType claim",async()=>{
    const f=fixture();const r=await invoke(f.auth);
    assert.equal(r.next,1);assert.equal(r.req.user.accountType,"normal");assert.equal(r.req.user.id,accountId);
    assert.equal(f.calls.length,2);assert.match(f.calls[1].sql,/revoked_at IS NULL/);
    assert.match(f.calls[1].sql,/expires_at > NOW\(\)/);
});
test("missing or unknown account identity is denied",async()=>{
    for(const options of [{missing:true},{account:{account_type:"unknown"}}]){
        const f=fixture(options);const r=await invoke(f.auth);assert.equal(r.res.code,401);assert.equal(r.next,0);
    }
});
test("stale auth version does not normalize suspension or read session state",async()=>{
    for(const method of ["auth","optional"]){
        const f=fixture({account:{auth_version:3,status:"suspended"},expiredSuspension:true});
        const r=await invoke(f[method]);assert.equal(r.res.code,401);assert.equal(f.calls.length,1);
    }
});
test("revoked sessions reject required auth and clear optional identity without suspension writes",async()=>{
    for(const method of ["auth","optional"]){
        const f=fixture({sessionActive:false,account:{status:"suspended"},expiredSuspension:true});
        const r=await invoke(f[method]);assert.equal(r.req.user,null);
        assert.equal(r.next,method==="optional"?1:0);
        assert.equal(r.res.code,method==="optional"?200:401);
        assert.equal(f.calls.some(q=>/UPDATE/.test(q.sql)),false);
    }
});
test("legacy sessionless tokens retain existing bounded-expiry compatibility",async()=>{
    const f=fixture({payload:{sub:accountId,authVersion:2,exp:4000000000}});
    const r=await invoke(f.auth);assert.equal(r.next,1);assert.equal(f.calls.length,1);
});
test("status and email checks remain enforced; expired suspension normalization remains possible",async()=>{
    for(const account of [{status:"suspended"},{status:"banned"},{status:"pending_deletion"},{email_verified_at:null}]){
        const f=fixture({account});const r=await invoke(f.auth);assert.equal(r.res.code,403);assert.equal(r.next,0);
    }
    const f=fixture({account:{status:"suspended"},expiredSuspension:true});
    const r=await invoke(f.auth);assert.equal(r.next,1);assert.ok(f.calls.some(q=>/UPDATE accounts/.test(q.sql)));
});
test("database failures stay server errors rather than anonymous fallback",async()=>{
    for(const method of ["auth","optional"]){
        const f=fixture({dbError:true});const r=await invoke(f[method]);assert.equal(r.res.code,500);assert.equal(r.next,0);assert.equal(r.req.user,null);
    }
});
test("restriction recheck rejects all non-active states, including a state change after auth",async()=>{
    for(const status of ["restricted","suspended","banned","pending_deletion","unknown"]){
        const f=fixture({recheckStatus:status});const req=request();await invoke(f.auth,req);
        const r=await invoke(f.unrestricted,req);assert.equal(r.res.code,403);assert.equal(r.next,0);
    }
    const f=fixture();const req=request();await invoke(f.auth,req);assert.equal((await invoke(f.unrestricted,req)).next,1);
});
test("session guard rejects invalid identifiers without issuing a query",async()=>{
    const db={query(){throw Error("Unexpected query");}};
    assert.equal(await sessionGuard(db,"invalid",sessionId),false);
    assert.equal(await sessionGuard(db,accountId,sessionId+"\n"),false);
});

function routeChains(file,f){
    const handlers=new Map();const router={use(){},param(){}};
    for(const verb of ["get","post","put","patch","delete"])router[verb]=(url,...chain)=>handlers.set(`${verb} ${url}`,chain);
    const forbidden=()=>{throw Error("Unexpected external/service/privacy/writer call");};
    const multer=()=>({single:()=>forbidden});multer.diskStorage=()=>({});
    const deps={express:{Router:()=>router},multer,crypto:{randomUUID:()=>accountId},https:{get:forbidden,request:forbidden},
        path,"fs/promises":new Proxy({},{get:()=>forbidden}),child_process:{execFile:forbidden},util:{promisify:()=>forbidden},
        "../db":f.db,"../middleware/auth":f.auth,"../middleware/optionalAuth":f.optional,
        "../middleware/requireUnrestricted":f.unrestricted,"../services/postIdentity":identity,
        "../services/postOptions":require("../services/postOptions"),"../services/mediaPublicUrl":forbidden,
        "../services/mediaPlaybackReference":{},"../services/anonymousAlias":{},
        "../services/reelMusicSelection":{},"../services/reelMusicAudio":{},"../services/r2FirstMedia":{},
        "../services/r2Mirror":forbidden,"../middleware/accountUploadLimiter":{limitAccountUpload:()=>forbidden},
        "../middleware/privatePostVisibility":{fromParam:forbidden,fromBody:forbidden,fromReadableParam:forbidden,fromReadableBody:forbidden}};
    load(file,deps);return handlers;
}
async function chainRun(chain,req,res){
    async function walk(index){
        if(index===chain.length||res.ended)return;
        let following;
        await chain[index](req,res,()=>{following=walk(index+1);return following;});
        await following;
    }
    await walk(0);
}
test("actual Post/Comment/Reel registered creation chains stop unauthenticated and restricted requests",async()=>{
    for(const [file,key] of [["routes/posts.js","post /"],["routes/comments.js","post /"],
        ["routes/reels.js","post /:reelId/comments"],["routes/reels.js","put /:reelId/reaction"]]){
        for(const restricted of [false,true]){
            const f=fixture({account:restricted?{status:"restricted"}:{}});
            const chain=routeChains(file,f).get(key);assert.ok(chain,key);
            assert.equal(chain[0],f.auth);assert.equal(chain[1],f.unrestricted);
            const req=request(restricted?"Bearer synthetic-token":null);const res=response();
            await chainRun(chain,req,res);assert.equal(res.code,restricted?403:401,`${file} ${key}`);
            assert.equal(f.calls.some(q=>/INSERT|UPDATE|DELETE/.test(q.sql)),false);
        }
    }
});
test("authenticated normal Post creation still stops at closed gate; mixed-mode is still refused",async()=>{
    for(const mode of ["normal","anonymous"]){
        const f=fixture();const req=request();req.body.postingMode=mode;const res=response();
        await chainRun(routeChains("routes/posts.js",f).get("post /"),req,res);
        assert.equal(res.code,503);assert.equal(gates.IDENTITY_SCHEMA_READY,false);assert.equal(gates.IDENTITY_WRITERS_READY,false);
    }
});
test("login and refresh source both wire the shared signing algorithm; edited modules parse",()=>{
    const auth=source("routes/auth.js");
    assert.equal((auth.match(/jwt\.sign\(/g)||[]).length,2);
    assert.equal((auth.match(/algorithm: ACCESS_TOKEN_ALGORITHM/g)||[]).length,2);
    for(const file of ["routes/auth.js","middleware/auth.js","middleware/optionalAuth.js","middleware/requireUnrestricted.js",
        "services/sessionTokenGuard.js","services/accessTokenPolicy.js"])new vm.Script(source(file),{filename:file});
});
