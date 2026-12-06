'use strict';
// STAGING ONLY: executed inside an isolated, disposable PG18 private socket test.
// Uses actual Basubasa signed assembly and real pg connections; R2 is in-memory.
// This deliberately bypasses permanently-closed HTTP route feature switches.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const {Readable} = require('node:stream');
const {Pool} = require('pg');
const {createSignedVideoHttpAssembly} = require('../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs');
const {strictBufferRefusalActive,consumeForBufferWrite} = require('../backend/services/r2JournaledBufferFence');
function failure(stage,error){
  // No arbitrary error strings, SQL, credentials, paths, request bodies or proofs.
  // The error object's structured PostgreSQL relation identifies missing grants.
  const sqlstate=/^[0-9A-Z]{5}$/.test(error?.code||'')?error.code:null;
  const str=x=>typeof x==='string' && /^[a-z_][a-z0-9_]{0,79}$/i.test(x)?x:null;
  const m=sqlstate==='42501' && typeof error?.message==='string'
    ? /^permission denied for (table|schema|sequence|function|relation) ([a-z_][a-z0-9_]{0,79})$/i.exec(error.message)
    : null;
  const diagnostic={status:'NO_GO',stage,sqlstate,
    permission_kind:m?.[1]?.toLowerCase()||null,
    permission_object:str(m?.[2])||str(error?.table)||str(error?.schema)||null,
    pg_routine:str(error?.routine)||null};
  process.stdout.write(JSON.stringify(diagnostic)+'\n');
  process.exitCode=1;
}
async function run(){
  if(process.env.NODE_ENV!=='test' || process.env.BASUBASA_PG_PRIVATE_ONLY!=='1' ||
     process.env.BASUBASA_REFUSE_UNJOURNALED_R2_BUFFER_WRITES!=='1')throw Error('UNSAFE_TEST_CONFIG');
  const config=JSON.parse(process.env.BASUBASA_SCRATCH_CONTEXT||'{}');
  const {socket,port,db,webPass,journalPass,storyPass,reelPass,owner,session,anon,anonSession,secret,dir} = config;
  for(const key of ['socket','db','webPass','journalPass','storyPass','reelPass','owner','session','anon','anonSession','secret','dir']){
    assert.equal(typeof config[key],'string');assert.ok(config[key].length>3);
  }
  assert.ok(socket.startsWith('/home/samman/basubasa-reel-pair-scratch-'));
  assert.ok(dir.startsWith('/home/samman/basubasa-reel-pair-scratch-'));
  assert.ok(/^basubasa_staging_[0-9a-f]{16}$/.test(db));
  const all=[];
  function pool(user,password){const p=new Pool({host:socket,port,database:db,user,password,ssl:false,max:2,
    connectionTimeoutMillis:5000,idleTimeoutMillis:1500,statement_timeout:20000,query_timeout:24000});all.push(p);return p;}
  const webPool=pool('basubasa_web_staging',webPass);
  const journalLoginPool=pool('basubasa_r2_video_login',journalPass);
  const storyCommitPool=pool('basubasa_story_login',storyPass);
  const reelCommitPool=pool('basubasa_reel_pair_login',reelPass);
  const stored=new Map();const observed=[];
  const r2=Object.freeze({
    async uploadBuffer({kind,key,buffer,contentType,capability}){
      assert.equal(strictBufferRefusalActive(),true);
      consumeForBufferWrite({capability,kind,key,buffer,contentType});
      assert.equal(kind,'reels');assert.ok(Buffer.isBuffer(buffer));
      const k=kind+':'+key;assert.equal(stored.has(k),false,'CREATE_ONLY');
      stored.set(k,{bytes:Buffer.from(buffer),contentType});observed.push('PUT:'+key);
      return {provider:'r2',key,sizeBytes:buffer.length};
    },
    async headObject({kind,key}){
      const item=stored.get(kind+':'+key);if(!item)throw Error('NOT_FOUND');
      return {ContentLength:item.bytes.length,ETag:'"'+crypto.createHash('sha256').update(item.bytes).digest('hex')+'"',ContentType:item.contentType};
    },
    async getObject({kind,key,ifMatch}){
      const item=stored.get(kind+':'+key);if(!item)throw Error('NOT_FOUND');
      const etag='"'+crypto.createHash('sha256').update(item.bytes).digest('hex')+'"';
      if(etag!==ifMatch)throw Error('ETAG_MISMATCH');
      return {ContentLength:item.bytes.length,ETag:etag,ContentType:item.contentType,Body:Readable.from([Buffer.from(item.bytes)])};
    }
  });
  const readAccount=async(dbConn,{user})=>{
    const res=await dbConn.query(`SELECT a.status,a.account_type,a.auth_version,a.email_verified_at,
      a.deactivated_at,a.deletion_requested_at,a.suspended_until FROM public.accounts a
      JOIN public.sessions s ON s.account_id=a.id AND s.id=$2
      WHERE a.id=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,[user.id,user.sessionId]);
    return res.rowCount===1?{outcome:'ok',account:res.rows[0]}:{outcome:'denied'};
  };
  let stage='INIT';
  try{
    stage='ASSEMBLY';
    const worker=createSignedVideoHttpAssembly({webPool,journalLoginPool,storyCommitPool,reelCommitPool,r2,signingKey:secret,readAccount});
    const principal={id:owner,sessionId:session,authVersion:0,accountType:'normal'};
    const anonPrincipal={id:anon,sessionId:anonSession,authVersion:0,accountType:'anonymous'};
    const videoPath=path.join(dir,'staging-video-'+crypto.randomUUID()+'.mp4');
    const thumbnailPath=path.join(dir,'staging-thumbnail-'+crypto.randomUUID()+'.webp');
    const storyPath=path.join(dir,'staging-story-'+crypto.randomUUID()+'.mp4');
    // Test ONLY byte transport and database integrity. No claim these synthetic buffers are decoded videos.
    await Promise.all([fs.writeFile(videoPath,crypto.randomBytes(26000),{flag:'wx',mode:0o600}),
      fs.writeFile(thumbnailPath,crypto.randomBytes(6400),{flag:'wx',mode:0o600}),
      fs.writeFile(storyPath,crypto.randomBytes(21800),{flag:'wx',mode:0o600})]);
    const common={videoOutputPath:videoPath,thumbnailOutputPath:thumbnailPath,videoSizeBytes:26000,
      thumbnailSizeBytes:6400,videoProbe:{width:720,height:1280,duration:4.2},
      thumbnailProbe:{width:360,height:640},durationMs:4200};
    const ids=[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
    stage='NORMAL_REEL_REAL_ASSEMBLY';
    const normal=await worker.attachReel({principal,reelId:ids[0],videoMediaId:ids[1],thumbnailMediaId:ids[2],...common});
    assert.equal(normal.reelId,ids[0]);assert.equal(normal.deliveryApproved,false);
    stage='ANON_REEL_REAL_ASSEMBLY';
    const ar=[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
    const anonResult=await worker.attachReel({principal:anonPrincipal,reelId:ar[0],videoMediaId:ar[1],thumbnailMediaId:ar[2],caption:'Private synthetic',...common});
    assert.equal(anonResult.reelId,ar[0]);assert.ok(anonResult.anonymousAliasId);assert.equal(anonResult.deliveryApproved,false);
    stage='STORY_REAL_ASSEMBLY';
    const sid=crypto.randomUUID();
    const story=await worker.attachStory({principal,mediaId:sid,outputPath:storyPath,sizeBytes:21800,
      processedProbe:{codec:'h264',width:720,height:1280,duration:4.2},durationMs:4200});
    assert.equal(story.media.id,sid);assert.equal(story.deliveryApproved,false);
    stage='VERIFY_STORAGE_AND_HANDOFF';
    assert.equal(stored.size,5);
    process.stdout.write(JSON.stringify({status:'READY_INDEPENDENT_DB_VERIFICATION',
      reelIds:[ids[0],ar[0]],mediaIds:[...ids.slice(1),...ar.slice(1),sid],
      storyMediaId:sid,mediaCount:stored.size})+'\n');
  }catch(e){failure(stage,e)}
  finally{await Promise.allSettled(all.map(p=>p.end()));}
}
run().catch(e=>failure('INIT',e));
