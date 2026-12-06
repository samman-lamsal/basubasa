'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createVideoHttpWorkerAssembly,isVideoHttpWorkerAssembly}=require('../review_proposals/r2VideoDedicatedHttpWorkerAssembly_REVIEW_ONLY.cjs');
const reel=require('../backend/services/r2AttestedReelRouteReview.js');
const story=require('../backend/services/r2AttestedStoryVideoRouteReview.js');
const OWNER='b580a659-42bf-4ff9-8ac0-0c6144755cc8';
const BOUND={sessionId:'b580a659-42bf-4ff9-8ac0-0c6144755cc9',authVersion:2};
function fixture(options={}) {
  const events=[];let sessionCount=0;
  const webPool={connect(){throw Error('WEB POOL MUST NOT BE USED');}};
  const loginPool={async connect(){
    sessionCount++;
    const id=sessionCount;let effective='basubasa_r2_video_login';
    const session=options.badSession?'postgres':'basubasa_r2_video_login';
    let released=false;
    return {
      async query(sql,values){
        assert.equal(released,false,'discarded client cannot execute SQL');
        events.push('SQL:'+id+':'+String(sql).slice(0,30));
        if(sql==='SET ROLE basubasa_r2_video_worker'){effective='basubasa_r2_video_worker';return {rowCount:0};}
        if(sql.includes('pg_catalog.pg_has_role')){
          return {rowCount:1,rows:[{session_role:session,effective_role:session,
            can_login:true,superuser:false,create_db:false,create_role:false,
            replication:false,bypass_rls:false,may_set_worker:!options.cannotSetRole}]};
        }
        if(sql.includes('rolname=current_user')){
          return {rowCount:1,rows:[{session_role:session,effective_role:options.badWorker?'postgres':effective,
            can_login:options.workerCanLogin===true,superuser:options.superuser===true,
            create_db:false,create_role:false,replication:false,bypass_rls:false}]};
        }
        return {rowCount:1,rows:[{attempt_id:OWNER,state:'reserved',values}]};
      },
      release(error){released=true;events.push('RETIRED:'+id+':'+!!error);}
    };
  }};
  const r2={async uploadBuffer(){events.push('R2-PUT');},async headObject(){events.push('R2-HEAD');},async getObject(){events.push('R2-GET');}};
  const readAccount=async(db,input)=>{assert.strictEqual(db,webPool);return {outcome:'ok',account:{account_type:input.user.accountType,auth_version:input.user.authVersion,status:'active',email_verified_at:'2026-01-01T00:00:00Z',suspended_until:null}};};
  return {webPool,loginPool,r2,events,readAccount};
}
async function spyRoutes(callback) {
  const originalReel=reel.reviewAttach;const originalStory=story.reviewAttach;
  const calls=[];
  reel.reviewAttach=async (params)=>{calls.push({kind:'reel',params});return {review:true};};
  story.reviewAttach=async (params)=>{calls.push({kind:'story',params});return {review:true};};
  try {await callback(calls);} finally {reel.reviewAttach=originalReel;story.reviewAttach=originalStory;}
}
test('source-closed video HTTP assembly is not mounted in live routes or server',()=>{
  const root=path.resolve(__dirname,'..');
  for(const rel of ['backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/server.js']){
    assert.doesNotMatch(fs.readFileSync(path.join(root,rel),'utf8'),/r2VideoDedicatedHttpWorkerAssembly/);
  }
  assert.match(fs.readFileSync(path.join(root,'backend/services/r2AttestedReelRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
  assert.match(fs.readFileSync(path.join(root,'backend/services/r2AttestedStoryVideoRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
});
test('web pool reused as login or missing dependencies cannot issue assembly',()=>{
 const f=fixture();
 for(const args of [{webPool:f.webPool,loginPool:f.webPool,r2:f.r2},
   {webPool:f.webPool,loginPool:{},r2:f.r2},
   {webPool:f.webPool,loginPool:f.loginPool,r2:{uploadBuffer(){}}}]){
   assert.throws(()=>createVideoHttpWorkerAssembly(args),e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
 }
 assert.equal(isVideoHttpWorkerAssembly({attachReel(){},attachStory(){}}),false);
});
test('worker assembly never reads journal using web pool and retires roles after query',async()=>{
 const f=fixture();const a=createVideoHttpWorkerAssembly(f);
 assert.equal(isVideoHttpWorkerAssembly(a),true);assert.equal(Object.isFrozen(a),true);
 await spyRoutes(async calls=>{
   await a.attachReel({principal:{...BOUND,id:OWNER,accountType:'normal'},reelId:OWNER});
   assert.equal(calls.length,1);assert.equal(calls[0].params.authenticatedAccountId,OWNER);
   assert.equal(calls[0].params.authenticatedSessionId,BOUND.sessionId);
   assert.equal(calls[0].params.authenticatedAuthVersion,BOUND.authVersion);
   assert.notEqual(calls[0].params.pool,f.webPool);
   assert.equal(typeof calls[0].params.journal.reserve,'function');
   await calls[0].params.journal.reserve({attemptId:OWNER,mediaId:OWNER,ownerAccountId:OWNER,
     kind:'reels',key:'test',expectedBytes:4,expectedSha256:'f'.repeat(64),contentType:'video/mp4'});
 });
 assert.ok(f.events.some(x=>x.includes('RETIRED:1:true')));
 assert.equal(f.events.some(x=>x==='R2-PUT'),false);
});
test('the same restricted worker is provided for Reel and Story without web pool fallback',async()=>{
 const f=fixture();const a=createVideoHttpWorkerAssembly(f);
 await spyRoutes(async calls=>{
   await a.attachReel({principal:{...BOUND,id:OWNER,accountType:'anonymous'}});
   await a.attachStory({principal:{...BOUND,id:OWNER,accountType:'normal'}});
   assert.equal(calls.length,2);
   assert.equal(calls[0].kind,'reel');assert.equal(calls[1].kind,'story');
   assert.strictEqual(calls[0].params.pool,calls[1].params.pool);
   assert.strictEqual(calls[0].params.journal,calls[1].params.journal);
   assert.strictEqual(calls[0].params.r2,f.r2);
 });
});
test('cannot spoof principal or pass caller-owned pool, journal, R2, coordinator or account ID',async()=>{
 const f=fixture();const a=createVideoHttpWorkerAssembly(f);
 await spyRoutes(async calls=>{
   for(const prop of ['pool','journal','r2','coordinator','authenticatedAccountId','authenticatedAccountType','authenticatedSessionId','authenticatedAuthVersion']){
     await assert.rejects(a.attachReel({principal:{...BOUND,id:OWNER,accountType:'normal'},[prop]:{}}),
       e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
   }
   for(const bad of [{id:'wrong',accountType:'normal'}, {...BOUND,id:OWNER,accountType:'system'}]){
     await assert.rejects(a.attachReel({principal:bad}),e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
   }
   await assert.rejects(a.attachStory({principal:{...BOUND,id:OWNER,accountType:'anonymous'}}),
     e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
   assert.equal(calls.length,0);
 });
 assert.deepEqual(f.events,[]);
});
test('wrong login identity fails before SET ROLE, journal SQL or R2',async()=>{
 const f=fixture({badSession:true});const a=createVideoHttpWorkerAssembly(f);
 await spyRoutes(async calls=>{
   await a.attachReel({principal:{...BOUND,id:OWNER,accountType:'normal'}});
   await assert.rejects(calls[0].params.journal.reserve({attemptId:OWNER}),
     e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
 });
 assert.equal(f.events.some(x=>x.includes('SET ROLE')),false);
 assert.ok(f.events.some(x=>x.startsWith('RETIRED:')));
});
test('login without SET ROLE membership is refused before journal or R2',async()=>{
 const f=fixture({cannotSetRole:true});const a=createVideoHttpWorkerAssembly(f);
 await spyRoutes(async calls=>{
   await a.attachStory({principal:{...BOUND,id:OWNER,accountType:'normal'}});
   await assert.rejects(calls[0].params.journal.reserve({attemptId:OWNER}),
     e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
 });
 assert.equal(f.events.some(x=>x.includes('SET ROLE')),false);
});
test('wrong worker identity or superuser privileges fail after SET ROLE without write',async()=>{
 for(const options of [{badWorker:true},{workerCanLogin:true},{superuser:true}]){
   const f=fixture(options);const a=createVideoHttpWorkerAssembly(f);
   await spyRoutes(async calls=>{
     await a.attachStory({principal:{...BOUND,id:OWNER,accountType:'normal'}});
     await assert.rejects(calls[0].params.journal.reserve({attemptId:OWNER}),
       e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
   });
   assert.ok(f.events.some(x=>x.includes('SET ROLE')));
   assert.ok(f.events.some(x=>x.startsWith('RETIRED:')));
   assert.ok(!f.events.some(x=>x==='R2-PUT'));
 }
});
test('failed worker journal SQL discards its borrowed session without R2 calls',async()=>{
 const f=fixture();const original=f.loginPool.connect;
 f.loginPool.connect=async()=>{const c=await original();const query=c.query;
   c.query=async (sql,args)=>{if(String(sql).startsWith('INSERT INTO public.basubasa_r2_upload_attempts'))throw Error('permission revoked');return query(sql,args);};
   return c;};
 const a=createVideoHttpWorkerAssembly(f);
 await spyRoutes(async calls=>{
   await a.attachReel({principal:{...BOUND,id:OWNER,accountType:'normal'}});
   await assert.rejects(calls[0].params.journal.reserve({attemptId:OWNER}),/permission revoked/);
 });
 assert.ok(f.events.some(x=>x.startsWith('RETIRED:')));
 assert.equal(f.events.includes('R2-PUT'),false);
});
