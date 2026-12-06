'use strict';
const {logError:logFailureSafely}=require('./safeErrorLog');

const pool=require('../db'),crypto=require('node:crypto'),bcrypt=require('bcrypt'),jwt=require('jsonwebtoken');
const {invoke}=require('./sessionCapability');
const {isUuid,ACCESS_TOKEN_ALGORITHM}=require('./accessTokenPolicy');
const digest=value=>crypto.createHash('sha256').update(value,'utf8').digest('hex');
const opaque=value=>typeof value==='string'&&value.length>0&&value.length<=512;
function actor(user){
    if(!user||!isUuid(user.id)||!isUuid(user.sessionId)||!Number.isSafeInteger(user.authVersion)||user.authVersion<0)throw Error('Bound actor required');
    return [user.id,user.sessionId,user.authVersion];
}
function fail(res,result){
    const codes={invalid:401,denied:403,suspended:403,unverified:403,not_found:404};
    if(!Object.hasOwn(codes,result.outcome))throw Error('Unexpected session outcome');
    return res.status(codes[result.outcome]).json({success:false,error:result.outcome==='invalid'?'Invalid or expired credentials':result.outcome==='not_found'?'Active session not found':'Account is not authorized',...(result.outcome==='unverified'?{verificationRequired:true}:{})});
}
function token(result){
    const a=result.account;
    if(!a||!isUuid(a.id)||!isUuid(result.sessionId)||!['normal','anonymous'].includes(a.account_type)||
       !['active','restricted'].includes(a.status)||!Number.isSafeInteger(a.auth_version)||a.auth_version<0)throw Error('Invalid issued session');
    return jwt.sign({sub:a.id,accountType:a.account_type,authVersion:a.auth_version,sessionId:result.sessionId},process.env.JWT_ACCESS_SECRET,
        {algorithm:ACCESS_TOKEN_ALGORITHM,expiresIn:process.env.JWT_ACCESS_EXPIRES||'15m'});
}
async function transaction(res,work){
    let client,begun=false,rollbackAttempted=false,commitAttempted=false,failure=null;
    try{
        client=await pool.connect();
        await client.query('BEGIN');begun=true;
        const response=await work(client);
        if(response.failure){
            rollbackAttempted=true;
            await client.query('ROLLBACK');
            return fail(res,response.failure);
        }
        // COMMIT may succeed even if PostgreSQL's acknowledgment is lost.
        // Never roll back, retry or return an uncertain connection to the pool.
        commitAttempted=true;
        await client.query('COMMIT');
        return res.json(response.body);
    }catch(error){
        failure=error;
        if(client&&begun&&!rollbackAttempted&&!commitAttempted){
            rollbackAttempted=true;
            try{await client.query('ROLLBACK');}catch(_rollbackError){/* Preserve primary error. */}
        }
        // Do not log proof bodies, password snapshots, opaque tokens or driver SQL.
        logFailureSafely('api.service','Session operation failed');
        return res.status(500).json({success:false,error:'Session operation failed'});
    }finally{
        // pg Client.release(error) disposes the client instead of pooling it.
        try{if(client)client.release(failure||undefined);}catch(_releaseError){/* Do not mask response. */}
    }
}
async function login(req,res){
    const {email,password}=req.body||{};
    if(typeof email!=='string'||!email.trim()||email.trim().length>255||typeof password!=='string'||!password)return res.status(400).json({success:false,error:'Email and password are required'});
    let snapshot;
    try{const r=await invoke(pool,'lookup',[email.trim().toLowerCase()]);snapshot=r.account;
        if(r.outcome==='invalid')return fail(res,r);
        if(r.outcome!=='ok'||!snapshot||!isUuid(snapshot.id)||typeof snapshot.password_hash!=='string'||!Number.isSafeInteger(snapshot.auth_version))throw Error('Invalid snapshot');
        if(!await bcrypt.compare(password,snapshot.password_hash))return fail(res,{outcome:'invalid'});
    }catch(error){return res.status(500).json({success:false,error:'Login failed'});}
    const refreshToken=crypto.randomBytes(64).toString('hex');
    return transaction(res,async client=>{
        const r=await invoke(client,'login',[snapshot.id,snapshot.password_hash,snapshot.auth_version,digest(refreshToken)]);
        if(r.outcome!=='ok')return {failure:r};
        if(r.account?.id!==snapshot.id||r.account?.auth_version!==snapshot.auth_version)throw Error('Login identity changed');
        const accessToken=token(r),a=r.account;
        return {body:{success:true,account:{id:a.id,accountType:a.account_type,email:a.email,status:a.status},accessToken,refreshToken}};
    });
}
async function refresh(req,res){
    if(!opaque(req.body?.refreshToken))return res.status(400).json({success:false,error:'Refresh token is required'});
    const next=crypto.randomBytes(64).toString('hex');
    return transaction(res,async client=>{const r=await invoke(client,'refresh',[digest(req.body.refreshToken),digest(next)]);
        return r.outcome!=='ok'?{failure:r}:{body:{success:true,accessToken:token(r),refreshToken:next}};});
}
async function logout(req,res){
    if(!opaque(req.body?.refreshToken))return res.status(400).json({success:false,error:'Refresh token is required'});
    return transaction(res,async client=>{const r=await invoke(client,'logout',[digest(req.body.refreshToken)]);
        return r.outcome!=='ok'?{failure:r}:{body:{success:true,message:'Logged out successfully'}};});
}
async function logoutAll(req,res){return transaction(res,async client=>{const r=await invoke(client,'logout_all',actor(req.user));
    if(r.outcome!=='ok')return {failure:r};if(!Number.isSafeInteger(r.removed)||r.removed<0)throw Error('Invalid session count');
    return {body:{success:true,message:'Logged out from all devices',sessionsRemoved:r.removed}};});}
async function revoke(req,res){
    if(!isUuid(req.params.sessionId))return res.status(400).json({success:false,error:'Invalid session ID'});
    return transaction(res,async client=>{const r=await invoke(client,'revoke',[...actor(req.user),req.params.sessionId]);
        return r.outcome!=='ok'?{failure:r}:{body:{success:true,revokedSessionId:req.params.sessionId}};});
}
async function list(req,res){return transaction(res,async client=>{const r=await invoke(client,'list',actor(req.user));
    if(r.outcome!=='ok')return {failure:r};if(!Array.isArray(r.sessions)||r.sessions.length>101)throw Error('Invalid sessions');
    const rows=r.sessions.map(s=>{if(!isUuid(s.id)||typeof s.createdAt!=='string'||!Number.isFinite(Date.parse(s.createdAt))||typeof s.expiresAt!=='string'||!Number.isFinite(Date.parse(s.expiresAt)))throw Error('Invalid session row');return {id:s.id,createdAt:s.createdAt,expiresAt:s.expiresAt};});
    return {body:{success:true,sessions:rows.slice(0,100),hasMore:rows.length>100}};});}
module.exports={login,refresh,logout,logoutAll,revoke,list};
