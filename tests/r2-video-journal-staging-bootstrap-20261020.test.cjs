'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');
const {prepareJournalOnlyVideoStaging}=require('../review_proposals/r2VideoJournalStagingBootstrap_REVIEW_ONLY.cjs');
const DB='basubasa_video_0123456789abcdef';
const refused=e=>e?.code==='R2_VIDEO_JOURNAL_STAGING_BOUNDARY_REQUIRED';
function fixture(overrides={}){
 const events=[];let count=0;
 const webRole={database_name:DB,pg18:true,private_socket:true,
  session_role:'basubasa_web_staging',effective_role:'basubasa_web_staging',
  can_login:true,superuser:false,create_db:false,create_role:false,
  replication:false,bypass_rls:false,may_set_video_worker:false,
  media_insert:false,media_update:false,journal_insert:false,journal_update:false,journal_delete:false};
 const loginRole={database_name:DB,pg18:true,private_socket:true,
  session_role:'basubasa_r2_video_login',effective_role:'basubasa_r2_video_login',
  can_login:true,superuser:false,create_db:false,create_role:false,
  replication:false,bypass_rls:false,may_set_video_worker:true};
 const workerRole={...loginRole,effective_role:'basubasa_r2_video_worker',can_login:false,
  journal_select:true,journal_insert:true,journal_update:true,journal_delete:false,
  media_insert:false,media_update:false,accounts_select:false};
 const make=(kind)=>({async connect(){count++;const seq=count;events.push('borrow:'+kind+':'+seq);
  let released=false;let role='login';return {
   async query(sql){assert.equal(released,false);
    if(sql==='SET ROLE basubasa_r2_video_worker'){events.push('set-role');role='worker';return {rowCount:0,rows:[]};}
    const key=kind==='web'?'web':role==='worker'?'worker':'login';
    return {rowCount:1,rows:[{...(key==='web'?webRole:key==='worker'?workerRole:loginRole),...(overrides[key]||{})}]};
   },release(reason){assert.equal(released,false);released=true;assert.ok(reason instanceof Error);events.push('discard:'+kind+':'+seq);}
  };}});
 const r2={async uploadBuffer(){throw Error('R2 must remain untouched');},async headObject(){throw Error('R2 must remain untouched');},async getObject(){throw Error('R2 must remain untouched');}};
 return {webPool:make('web'),loginPool:make('video'),r2,expectedDatabase:DB,events};
}
test('healthy journal-only staging refuses to claim full video attachment acceptance',async()=>{
 const f=fixture();const res=await prepareJournalOnlyVideoStaging(f);
 assert.equal(res.journalWorkerReady,true);assert.equal(res.fullAttachmentWriterReady,false);
 assert.equal(res.releaseApproved,false);assert.equal(res.missingBoundary,'SIGNED_VIDEO_MEDIA_AND_RIGHTS_TRANSACTION');
 assert.equal(typeof res.assembly.attachReel,'function');assert.equal(typeof res.assembly.attachStory,'function');
 assert.deepEqual(f.events,['borrow:web:1','discard:web:1','borrow:video:2','set-role','discard:video:2']);
});
test('no database borrow for production mode, absent or unsafe expected database, or shared pool',async()=>{
 const f=fixture();const cases=[{...f,expectedDatabase:'socialapp_db'},
  {...f,expectedDatabase:'basubasa_video_0123'}, {...f,loginPool:f.webPool},
  {...f,r2:null}, {...f,expectedDatabase:undefined}];
 for(const args of cases)await assert.rejects(prepareJournalOnlyVideoStaging(args),refused);
 assert.deepEqual(f.events,[]);
 const old=process.env.NODE_ENV;
 try{process.env.NODE_ENV='production';await assert.rejects(prepareJournalOnlyVideoStaging(f),refused);}
 finally{if(old===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old;}
 assert.deepEqual(f.events,[]);
});
test('incorrect web database or elevated privilege is rejected before video role borrow',async()=>{
 for(const web of [{database_name:'basubasa_video_aaaaaaaaaaaaaaaa'},
  {superuser:true},{may_set_video_worker:true},{media_insert:true},
  {journal_update:true},{private_socket:false},{session_role:'postgres'}]){
  const f=fixture({web});await assert.rejects(prepareJournalOnlyVideoStaging(f),refused);
  assert.deepEqual(f.events,['borrow:web:1','discard:web:1']);
 }
});
test('incorrect video login or role membership fails without SET ROLE',async()=>{
 for(const login of [{session_role:'postgres'},{database_name:'basubasa_video_aaaaaaaaaaaaaaaa'},
  {pg18:false},{may_set_video_worker:false},{superuser:true},{private_socket:false}]){
  const f=fixture({login});await assert.rejects(prepareJournalOnlyVideoStaging(f),refused);
  assert.equal(f.events.includes('set-role'),false);
  assert.equal(f.events.filter(x=>x.startsWith('discard:')).length,2);
 }
});
test('journal worker with write access to media/accounts or DELETE cannot pass readiness',async()=>{
 for(const worker of [{media_insert:true},{media_update:true},{accounts_select:true},
  {journal_delete:true},{journal_insert:false},{journal_update:false},{journal_select:false},
  {effective_role:'postgres'},{can_login:true},{bypass_rls:true},{database_name:'wrong'}]){
  const f=fixture({worker});await assert.rejects(prepareJournalOnlyVideoStaging(f),refused);
  assert.equal(f.events.includes('set-role'),true);
  assert.equal(f.events.filter(x=>x.startsWith('discard:')).length,2);
 }
});
test('read-only review component is not mounted and original video switches stay disabled',()=>{
 const root=path.resolve(__dirname,'..');
 for(const name of ['backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/server.js']){
  assert.doesNotMatch(fs.readFileSync(path.join(root,name),'utf8'),/r2VideoJournalStagingBootstrap/);
 }
 for(const name of ['backend/services/r2AttestedReelRouteReview.js','backend/services/r2AttestedStoryVideoRouteReview.js']){
  assert.match(fs.readFileSync(path.join(root,name),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
 }
});
