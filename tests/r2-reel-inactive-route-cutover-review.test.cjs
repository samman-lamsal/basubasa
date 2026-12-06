'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const route=require('../backend/services/r2AttestedReelRouteReview.js');
const OWNER='c61e8638-7562-4e75-b29f-a9a079b6ff74';
const REEL='e11fa2db-cb31-4181-aab3-275351488f93';
const V='391cb6f1-9d58-4af4-9e45-854c832a9d9a';
const T='891cb6f1-9d58-4af4-9e45-854c832a9d9a';
const source=fs.readFileSync(path.join(__dirname,'../backend/routes/reels.js'),'utf8').replace(/\r\n/g,'\n'); // CRLF checkouts: compare normalized text
const implementation=fs.readFileSync(path.join(__dirname,'../backend/services/r2AttestedReelRouteReview.js'),'utf8');
async function fixture(fn){const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'basubasa-reel-route-review-'));const video=Buffer.from('trusted-final-video-bytes');const thumbnail=Buffer.from('trusted-final-thumbnail-bytes');const v=path.join(dir,'processed.mp4'),t=path.join(dir,'processed.webp');await fsp.writeFile(v,video);await fsp.writeFile(t,thumbnail);const calls=[];const passed=[];const env={calls,passed,video,thumbnail,dir,v,t};try{return await fn(env);}finally{await fsp.rm(dir,{recursive:true,force:true});}}
function input(f,override={}){return {
 pool:{connect:async()=>{throw Error('should not connect to DB in mocked inspection');}},
 journal:{confirmAttachedInTransaction:async()=>{}},
 r2:{uploadBuffer:async()=>{throw Error('R2 should not run in route inspection mock');},headObject:async()=>{},getObject:async()=>{throw Error('R2 should not run in route inspection mock');}},
 authenticatedAccountId:OWNER,authenticatedAccountType:'normal',reelId:REEL,
 authenticatedSessionId:'00000000-0000-4000-8000-000000000001',authenticatedAuthVersion:2,
 videoMediaId:V,thumbnailMediaId:T,videoOutputPath:f.v,thumbnailOutputPath:f.t,
 videoSizeBytes:f.video.length,thumbnailSizeBytes:f.thumbnail.length,
 videoProbe:{width:1080,height:1920,duration:10},
 thumbnailProbe:{width:360,height:640},durationMs:10000,
 insertReelAndRightsInTransaction:async()=>{},
 coordinator:async args=>{f.calls.push('coordinator');f.passed.push(args);return {reelId:args.reelId,deliveryApproved:false,physicalDeletionAuthorized:false};},
 ...override
};}
function assertNoWrites(f){assert.deepEqual(f.calls,[]);}

test('release flag is CLOSED even if env requests attested Reel writers',()=>{const old=process.env.BASUBASA_ATTESTED_REEL_WRITERS;try{process.env.BASUBASA_ATTESTED_REEL_WRITERS='enabled';for(const accountType of ['normal','anonymous'])assert.equal(route.isEnabledFor({cloudFirst:true,accountId:OWNER,accountType}),false);assert.match(implementation,/const RELEASE_APPROVED_IN_SOURCE = false/);}finally{if(old===undefined)delete process.env.BASUBASA_ATTESTED_REEL_WRITERS;else process.env.BASUBASA_ATTESTED_REEL_WRITERS=old;}});
test('valid final MP4/WebP snapshots bind dimensions duration SHA and unique keys before coordinator',()=>fixture(async f=>{const result=await route.reviewAttach(input(f));assert.equal(result.reelId,REEL);assert.equal(result.deliveryApproved,false);assert.equal(result.physicalDeletionAuthorized,false);assert.deepEqual(f.calls,['coordinator']);const a=f.passed[0];assert.equal(a.video.key,`reels/videos/${V}.mp4`);assert.equal(a.thumbnail.key,`reels/thumbnails/${T}.webp`);assert.equal(a.video.expectedSha256,crypto.createHash('sha256').update(f.video).digest('hex'));assert.equal(a.thumbnail.expectedSha256,crypto.createHash('sha256').update(f.thumbnail).digest('hex'));assert.equal(a.processedMetadata.video.sha256,a.video.expectedSha256);assert.equal(a.processedMetadata.thumbnail.sha256,a.thumbnail.expectedSha256);assert.deepEqual({width:a.processedMetadata.video.width,height:a.processedMetadata.video.height,durationMs:a.processedMetadata.video.durationMs},{width:1080,height:1920,durationMs:10000});assert.deepEqual({width:a.processedMetadata.thumbnail.width,height:a.processedMetadata.thumbnail.height},{width:360,height:640});assert.equal(a.video.ownerAccountId,OWNER);assert.equal(a.video.kind,'reels');assert.equal(a.video.contentType,'video/mp4');assert.equal(a.thumbnail.contentType,'image/webp');assert.notEqual(a.video.attemptId,a.thumbnail.attemptId);assert.ok(a.journal); }));
test('anonymous actor may enter authenticated reviewed coordinator with correct ownership',()=>fixture(async f=>{await route.reviewAttach(input(f,{authenticatedAccountType:'anonymous'}));assert.equal(f.passed[0].authenticatedAccountType,'anonymous');}));
test('invalid actor and spoofed Reel/media identity rejected before coordinator',()=>fixture(async f=>{for(const override of [{authenticatedAccountId:'fake'},{reelId:V},{thumbnailMediaId:V},{authenticatedAccountType:'system'},{authenticatedAccountType:'anonymous',authenticatedAccountId:'not-a-uuid'}]){await assert.rejects(route.reviewAttach(input(f,override)),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}}));
test('missing DB/storage collaborators and publishing callback fail before IO',()=>fixture(async f=>{for(const over of [{pool:{}},{r2:{}},{insertReelAndRightsInTransaction:null},{journal:{}}]){await assert.rejects(route.reviewAttach(input(f,over)),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}}));
test('rejected or stale MP4 dimensions and duration never claim journal',()=>fixture(async f=>{for(const override of [{videoProbe:{width:0,height:1920,duration:10}},{videoProbe:{width:1080,height:1920,duration:9}},{videoProbe:{width:1080,height:1920,duration:60.2},durationMs:60000},{durationMs:0},{durationMs:60001}]){await assert.rejects(route.reviewAttach(input(f,override)),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}}));
test('invalid thumbnail width/height stop before any reservation',()=>fixture(async f=>{for(const probe of [{width:0,height:640},{width:360,height:8193},{width:320.5,height:640}]){await assert.rejects(route.reviewAttach(input(f,{thumbnailProbe:probe})),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}}));
test('video file size mismatch is refused before journal',()=>fixture(async f=>{await assert.rejects(route.reviewAttach(input(f,{videoSizeBytes:f.video.length+1})),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}));
test('thumbnail mismatch stops even after valid video snapshot, with no coordinator call',()=>fixture(async f=>{await assert.rejects(route.reviewAttach(input(f,{thumbnailSizeBytes:f.thumbnail.length+1})),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}));
test('missing or symlink final output cannot be hashed under O_NOFOLLOW',()=>fixture(async f=>{const link=path.join(f.dir,'replaced.webp');await fsp.symlink(f.t,link);await assert.rejects(route.reviewAttach(input(f,{thumbnailOutputPath:link})));await assert.rejects(route.reviewAttach(input(f,{videoOutputPath:path.join(f.dir,'missing.mp4')})));assertNoWrites(f);}));
test('file modification between probe and snapshot is rejected on size mismatch',()=>fixture(async f=>{await fsp.appendFile(f.v,Buffer.from('CHANGED'));await assert.rejects(route.reviewAttach(input(f)),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}));
test('coordinator uncertain result propagates without retry or alternative media insertion',()=>fixture(async f=>{const err=Object.assign(new Error('remote acknowledgment lost'),{code:'R2_UPLOAD_RECONCILIATION_REQUIRED'});await assert.rejects(route.reviewAttach(input(f,{coordinator:async()=>{f.calls.push('coordinator');throw err;}})),x=>x===err);assert.deepEqual(f.calls,['coordinator']);}));
test('actual Reel handler contains a source-disabled branch before legacy R2 upload',()=>{assert.match(source,/attestedReelRoute\.isEnabledFor\(/);assert.ok(source.indexOf('videoWorker.attachReel({')>source.indexOf('attestedReelRoute.isEnabledFor({'));assert.ok(source.indexOf('await videoWorker.attachReel({')<source.indexOf('await uploadVerified({\n                    kind: "reels"'));assert.ok(source.indexOf('filesCommitted = true; // atomic SQL already committed')>source.indexOf('await videoWorker.attachReel({'));assert.match(source,/return res\.status\(201\)/);});
test('inactive route re-probes final MP4 after any second encode, independently inspects WebP',()=>{const section=source.slice(source.indexOf('if (cloudFirst && attestedReelRoute.isEnabledFor('),source.indexOf('            if (cloudFirst) {\n                cloudUploadStarted = true;\n                await uploadVerified({',source.indexOf('if (cloudFirst && attestedReelRoute.isEnabledFor(')));assert.match(section,/probeVideo\(videoOutputPath\)/);assert.match(section,/probeThumbnail\(thumbnailOutputPath\)/);assert.match(source,/stream\.codec_name\s*!==\s*'webp'/);assert.match(section,/durationMs: finalDurationMs/);});
test('inactive branch rechecks Reel alias, music rights, privacy and returns without duplicate legacy INSERT',()=>{const a=source.indexOf('if (cloudFirst && attestedReelRoute.isEnabledFor(');const b=source.indexOf('            if (cloudFirst) {\n                cloudUploadStarted = true;\n                await uploadVerified({',a);const branch=source.slice(a,b);assert.doesNotMatch(branch,/getOrCreateAnonymousAlias\(/);assert.doesNotMatch(branch,/lookupLicensedTrack\(client, musicSelection, true\)/);assert.doesNotMatch(branch,/INSERT INTO public\.reels/);assert.match(branch,/requireSignedVideoWorker\(req\)/);assert.match(branch,/SELECT public_alias FROM public\.anonymous_aliases/);assert.match(branch,/SELECT is_private FROM public\.normal_profiles/);assert.match(branch,/filesCommitted = true/);assert.match(branch,/reviewStatus:'pending'/);assert.match(branch,/return res\.status\(201\)/);});
test('existing legacy Reel upload and local mirroring remain in the other branch',()=>{assert.match(source,/await uploadVerified\(\{\s*kind: "reels",\s*key: videoObjectKey/);assert.match(source,/await uploadVerified\(\{\s*kind: "reels",\s*key: thumbnailObjectKey/);assert.match(source,/await client\.query\("BEGIN"\)/);assert.match(source,/mirrorUploadedMedia\(\{\s*kind: "reels"/);assert.match(source,/cleanupUnreferenced\(\[/);});
test('attested adapter rejects unknown file size bounds and never contains physical deletion',()=>fixture(async f=>{for(const over of [{videoSizeBytes:50000000},{thumbnailSizeBytes:20000001}]){await assert.rejects(route.reviewAttach(input(f,over)),x=>x.code==='R2_REEL_ROUTE_INVALID');assertNoWrites(f);}assert.doesNotMatch(implementation,/deleteObject\s*\(/);assert.doesNotMatch(implementation,/unlink\s*\(/); }));

test('source-closed Reel route forwards verified middleware session and auth version',()=>{
 assert.match(source,/sessionId:\s*req\.user\.sessionId/);
 assert.match(source,/authVersion:\s*req\.user\.authVersion/);
 assert.match(implementation,/authenticatedSessionId,authenticatedAuthVersion/);
});
