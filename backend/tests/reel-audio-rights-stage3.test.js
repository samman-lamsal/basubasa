'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const {
 validId,validateOpenCase,validateDecision,validateAppeal,canAppeal,canStartRender
}=require('../services/reelAudioRightsPolicy');
const {renderMutedReel,verifyVideoOnly}=require('../services/reelAudioMute');

const goodUUID='11111111-1111-4111-8111-111111111111';
const reason='This rights concern was verified by a moderator using retained private evidence.';

test('case inputs and evidence references validate strictly',()=>{
 assert.equal(validId(goodUUID),true);
 assert.equal(validId('abc'),false);
 assert.ok(validateOpenCase({basis:'copyright_notice',reason,evidenceRef:'internal/copyright/case-12'}));
 assert.equal(validateOpenCase({basis:'copyright_notice',reason,evidenceRef:'https://example.com/track'}),null);
 assert.equal(validateOpenCase({basis:'copyright_notice',reason,evidenceRef:'../secret'}),null);
 assert.equal(validateOpenCase({basis:'noise',reason,evidenceRef:'case12345'}),null);
 assert.equal(validateOpenCase({basis:'copyright_notice',reason,evidenceRef:'case12345',unknown:true}),null);
});
test('moderation decisions are explicit and fully documented',()=>{
 assert.ok(validateDecision({action:'request_mute',note:reason}));
 assert.ok(validateDecision({action:'dismiss',note:reason}));
 assert.equal(validateDecision({action:'mute',note:reason}),null);
 assert.equal(validateDecision({action:'request_mute',note:'too short'}),null);
});
test('owner appeals require signed meaningful text and only eligible cases',()=>{
 assert.ok(validateAppeal({statement:'I own the rights to the original recording and can provide proof.',signature:'Jane Example',goodFaith:true}));
 assert.equal(validateAppeal({statement:'I own the rights to the original recording and can provide proof.',signature:'Jane Example',goodFaith:false}),null);
 assert.equal(canAppeal('pending'),false);
 assert.equal(canAppeal('mute_queued'),true);
 assert.equal(canAppeal('muted'),true);
 assert.equal(canStartRender('appeal_pending'),false);
 assert.equal(canStartRender('mute_queued'),true);
});
test('FFmpeg removes ALL audio without changing video frames',async()=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-audio-stage3-'));
 const input=path.join(tmp,'source.mp4');
 const output=path.join(tmp,'muted.mp4');
 try {
  await run('ffmpeg',[
   '-hide_banner','-loglevel','error','-y',
   '-f','lavfi','-i','color=c=blue:size=160x288:rate=12:duration=1.5',
   '-f','lavfi','-i','sine=frequency=440:duration=1.5',
   '-shortest','-c:v','libx264','-preset','ultrafast','-c:a','aac',input
  ],{timeout:20_000,maxBuffer:1024*1024});
  const rendered=await renderMutedReel(input,output);
  assert.equal(rendered.audioRemoved,true);
  assert.ok(rendered.bytes>100);
  await verifyVideoOnly(output);
  await assert.rejects(()=>renderMutedReel(input,output));
  const {stdout:source}=await run('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames','-of','default=noprint_wrappers=1',input]);
  const {stdout:muted}=await run('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames','-of','default=noprint_wrappers=1',output]);
  assert.equal(source.trim(),muted.trim());
 } finally {await fs.rm(tmp,{recursive:true,force:true});}
});
