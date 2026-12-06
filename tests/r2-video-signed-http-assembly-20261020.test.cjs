'use strict';
const {test} = require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const vm=require('node:vm');const path=require('node:path');
const crypto=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs'),'utf8');
const reelProof=require('../backend/services/r2ReelPairAttachmentProof_V1_REVIEW_ONLY.cjs');
const storyProof=require('../backend/services/r2StoryVideoAttachmentProof_V2_REVIEW_ONLY.cjs');
const UUID=()=>crypto.randomUUID();const SECRET='fa'.repeat(32);
function fixture(opts={}){
 const events=[];const owner=UUID();const sessionId=UUID();const attempt=UUID();const media=UUID();
 const reel=UUID(),video=UUID(),thumb=UUID(),va=UUID(),ta=UUID();
 const sha='f'.repeat(64);const tSha='a'.repeat(64);
 const principal={id:owner,sessionId,authVersion:2,accountType:opts.accountType||'normal'};
 const db=opts.crossDb?'different_db':'scratch_video';
 function fakePool(name,commitKind){
  return {
   async query(sql,values){events.push(name+':'+sql.split('\n')[0]);
    if(sql==='SELECT current_database() AS name')return {rowCount:1,rows:[{name:name==='reel'&&opts.crossDb?db:'scratch_video'}]};
    if(sql.startsWith('INSERT INTO public.story_video_upload_intents'))
       return {rowCount:1,rows:[{media_id:media,owner_account_id:owner,object_key:`reels/videos/${media}.mp4`,status:'uploading'}]};
    if(sql.startsWith('UPDATE public.story_video_upload_intents'))return {rowCount:1};
    throw Error('Unexpected pool query');
   },
   async connect(){
    let released=false;
    return {
     async query(sql,params){
      assert.equal(released,false);
      events.push(name+':'+(sql.startsWith('SELECT basubasa_attachment_private.attach_story_video_v2(')?'SIGNED_STORY':sql.startsWith('SELECT basubasa_attachment_private.attach_reel_pair_v1(')?'SIGNED_REEL':sql));
      if(sql.includes('AS login,current_user')) return {rowCount:1,rows:[{
         login:opts.badRole&&name==='reel'?'postgres':name==='story'?'basubasa_story_login':'basubasa_reel_pair_login',
         actor:name==='story'?'basubasa_story_login':'basubasa_reel_pair_login',database_name:'scratch_video',
         can_login:true,superuser:false,createdb:false,createrole:false,bypassrls:false,
         can_insert_media:!!opts.directDml,can_execute:true}]};
      if(sql==='BEGIN'||sql.startsWith('SET LOCAL')||sql==='ROLLBACK')return {rowCount:0};
      if(sql==='COMMIT'){if(opts.ambiguousCommit)throw Error('lost commit reply');return {rowCount:0};}
      if(sql.includes('attach_story_video_v2')){
        assert.equal(name,'story');assert.equal(params[2],owner);assert.equal(params[3],media);assert.equal(params[4],attempt);
        const signed=crypto.createHmac('sha256',Buffer.from(SECRET,'hex')).update(params[0]).digest('hex');
        assert.equal(params[1],signed);
        return {rowCount:1,rows:[{attached:{media_id:media,attempt_id:attempt,journal_state:'attached',pending_safety_review:true,delivery_approved:false}}]};
      }
      if(sql.includes('attach_reel_pair_v1')){
        assert.equal(name,'reel');const claim=JSON.parse(params[2]);
        assert.equal(claim.accountId,owner);assert.equal(claim.reelId,reel);
        assert.equal(params[1],crypto.createHmac('sha256',Buffer.from(SECRET,'hex')).update(params[0]).digest('hex'));
        return {rowCount:1,rows:[{attached:{reel_id:reel,video_media_id:video,thumbnail_media_id:thumb,anonymous_alias_id:principal.accountType==='anonymous'?UUID():null,pending_safety_review:true,delivery_approved:false}}]};
      }
      throw Error('Unexpected SQL '+sql);
     },release(error){released=true;events.push(name+':release:'+Boolean(error));}
    };
   }
  };
 }
 const web=fakePool('web'),journalLogin=fakePool('journal'),story=fakePool('story'),reelPool=fakePool('reel');
 const r2={uploadBuffer(){},headObject(){},getObject(){}};
 const modules={
  './r2UploadJournalDb_REVIEW_ONLY.cjs':{makeJournal:()=>({})},
  './r2VideoDedicatedHttpWorkerAssembly_REVIEW_ONLY.cjs':{createRestrictedPool:()=>({query:async(sql)=>({rowCount:1,rows:[{name:'scratch_video'}]})})},
  './r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs':{
   async createAttestedJournaledUpload({attempt:a,verification}){assert.equal(verification,'conditional_readback');events.push('R2_VERIFIED:'+a.mediaId);return {state:'verified',attemptId:a.attemptId,mediaId:a.mediaId,requiresAttachmentTransaction:true};}},
  '../backend/services/videoUploadAdmission':{admitVideoUpload:async(p,a)=>{assert.equal(p,web);return a;}},
  '../backend/services/r2AttestedStoryVideoRouteReview':{
   reviewAttach:async(p)=>p.coordinator({attempt:{attemptId:attempt,mediaId:media,ownerAccountId:owner,kind:'reels',key:`reels/videos/${media}.mp4`,contentType:'video/mp4',expectedBytes:21000,expectedSha256:sha},processedMetadata:{width:720,height:1280,durationMs:2500}})},
  '../backend/services/r2AttestedReelRouteReview':{
   reviewAttach:async(p)=>p.coordinator({reelId:reel,video:{attemptId:va,mediaId:video,ownerAccountId:owner,kind:'reels',key:`reels/videos/${video}.mp4`,contentType:'video/mp4',expectedBytes:21000,expectedSha256:sha},thumbnail:{attemptId:ta,mediaId:thumb,ownerAccountId:owner,kind:'reels',key:`reels/thumbnails/${thumb}.webp`,contentType:'image/webp',expectedBytes:6000,expectedSha256:tSha},durationMs:2500,processedMetadata:{video:{width:720,height:1280},thumbnail:{width:360,height:640}}})},
  '../backend/services/r2StoryVideoAttachmentProof_V2_REVIEW_ONLY.cjs':storyProof,
  '../backend/services/r2ReelPairAttachmentProof_V1_REVIEW_ONLY.cjs':reelProof
 };
 const module={exports:{}};
 vm.runInNewContext(`(function(require,module,exports){${source}\n})`,{},{filename:'signedAssembly.cjs'})(
  k=>{if(!(k in modules))throw Error('unknown dependency '+k);return modules[k];},module,module.exports);
 return {events,principal,owner,web,journalLogin,story,reelPool,r2,secret:SECRET,src:module.exports,reel,video,thumb,media};
}
function create(f){return f.src.createSignedVideoHttpAssembly({webPool:f.web,journalLoginPool:f.journalLogin,
 storyCommitPool:f.story,reelCommitPool:f.reelPool,r2:f.r2,signingKey:f.secret});}
test('real signed port yields source-issued, frozen assembly and rejects fake objects',()=>{
 const f=fixture(),a=create(f);assert.equal(f.src.isSignedVideoHttpAssembly(a),true);
 assert.equal(f.src.isSignedVideoHttpAssembly(Object.freeze({attachStory(){},attachReel(){}})),false);
 assert.ok(Object.isFrozen(a));
});
test('Story intent committed before verified R2 and signed SQL commit',async()=>{
 const f=fixture(),a=create(f),ret=await a.attachStory({principal:f.principal});
 assert.equal(ret.media.id,f.media);assert.equal(ret.deliveryApproved,false);
 const x=f.events;assert.ok(x.findIndex(t=>t.startsWith('web:INSERT'))<x.findIndex(t=>t.startsWith('R2_VERIFIED')));
 assert.ok(x.findIndex(t=>t.startsWith('R2_VERIFIED'))<x.findIndex(t=>t==='story:SIGNED_STORY'));
 assert.ok(x.includes('story:COMMIT'));
 assert.ok(!x.some(t=>/reel:SIGNED_REEL/.test(t)));
});
test('Reel pair verified before one signed SQL transaction without callback',async()=>{
 const f=fixture({accountType:'anonymous'}),a=create(f);
 const ret=await a.attachReel({principal:f.principal,reelId:f.reel,caption:'hello'});
 assert.equal(ret.reelId,f.reel);assert.equal(ret.deliveryApproved,false);assert.ok(ret.anonymousAliasId);
 assert.equal(f.events.filter(t=>t.startsWith('R2_VERIFIED')).length,2);
 assert.equal(f.events.filter(t=>t==='reel:SIGNED_REEL').length,1);
 assert.equal(f.events.filter(t=>t==='reel:COMMIT').length,1);
});
test('cross database and untrusted pool fail before upload',async()=>{
 const f=fixture({crossDb:true}),a=create(f);
 await assert.rejects(a.attachReel({principal:f.principal}),e=>e.code==='SIGNED_VIDEO_ATTACHMENT_DENIED');
 assert.equal(f.events.filter(x=>x.startsWith('R2_VERIFIED')).length,0);
 const other=fixture();assert.throws(()=>other.src.createSignedVideoHttpAssembly({webPool:other.web,journalLoginPool:other.web,storyCommitPool:other.story,reelCommitPool:other.reelPool,r2:other.r2,signingKey:SECRET}),e=>e.code==='SIGNED_VIDEO_ATTACHMENT_DENIED');
});
test('invalid session and unsigned HTTP overrides are denied',async()=>{
 const f=fixture(),a=create(f);
 await assert.rejects(a.attachStory({principal:{...f.principal,sessionId:'invalid'}}),e=>e.code==='SIGNED_VIDEO_ATTACHMENT_DENIED');
 await assert.rejects(a.attachReel({principal:f.principal,pool:f.web}),e=>e.code==='SIGNED_VIDEO_ATTACHMENT_DENIED');
 assert.equal(f.events.filter(x=>x.startsWith('R2_VERIFIED')).length,0);
});
test('commit uncertainty requires reconciliation and disposes connection',async()=>{
 const f=fixture({ambiguousCommit:true}),a=create(f);
 await assert.rejects(a.attachStory({principal:f.principal}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
 assert.ok(f.events.includes('story:release:true'));
 assert.ok(f.events.some(x=>x.startsWith('web:UPDATE')));
});
test('wrong SQL login or direct media-write privilege never executes attachment function',async()=>{
 for(const opt of [{badRole:true},{directDml:true}]){
  const f=fixture(opt),a=create(f);
  await assert.rejects(a.attachReel({principal:f.principal}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
  assert.equal(f.events.includes('reel:SIGNED_REEL'),false);
  assert.ok(f.events.includes('reel:release:true'));
 }
});
test('legacy source gates remain source-closed',()=>{
 const root=path.resolve(__dirname,'..');
 for(const name of ['r2AttestedStoryVideoRouteReview.js','r2AttestedReelRouteReview.js'])
  assert.match(fs.readFileSync(path.join(root,'backend/services',name),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
 const reelSource=fs.readFileSync(path.join(root,'backend/routes/reels.js'),'utf8');
 const storySource=fs.readFileSync(path.join(root,'backend/routes/storyVideoUploads.js'),'utf8');
 assert.match(reelSource,/requireSignedVideoWorker\(req\)/);
 assert.match(storySource,/requireSignedVideoWorker\(req\)/);
 assert.doesNotMatch(reelSource,/insertReelAndRightsInTransaction: async/);
});
