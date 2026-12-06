'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { parseReelMusicSelection, validateLicensedTrack, isPrivateMusicKey } = require('../services/reelMusicSelection');
const { planPreviewRange } = require('../services/musicPreview');
const { musicTranscodeInputArgs } = require('../services/reelMusicAudio');
const ID = '8b431511-4143-4b27-87dc-f6245a6bf4db';
const base = { musicTrackId:ID, musicStartMs:'1000', musicDurationMs:'2000', musicVolume:'80', originalVolume:'50' };

test('music selection fail-closed and bounded', () => {
    assert.equal(parseReelMusicSelection({}, 3000, false).selection, null);
    assert.ok(parseReelMusicSelection(base, 3000, false).error);
    const select = parseReelMusicSelection(base, 3000, true);
    assert.equal(select.selection.durationMs, 2000);
    assert.equal(select.selection.musicVolume, 80);
    for (const fields of [
        {...base, musicStartMs:'-1'}, {...base, musicStartMs:'1.5'},
        {...base, musicDurationMs:'200000'}, {...base, musicDurationMs:'3001'},
        {...base, originalVolume:'101'}, {...base, musicVolume:'0;evil'},
        {...base, musicTrackId:'invalid'}, {musicDurationMs:'1000'}
    ]) assert.ok(parseReelMusicSelection(fields, 3000, true).error);
});

test('license eligibility and private audio path constraints', () => {
    const track = {
        status:'approved', rights_verified_at: new Date(), rights_evidence_ref:'safe/license-1',
        audio_object_key:'music/tracks/original_song.mp3',
        preview_object_key:'music/previews/original_song.mp3', rights_revoked_at:null,
        sync_allowed:true,ugc_allowed:true,ads_allowed:true,mobile_allowed:true,
        worldwide_allowed:true,preview_allowed:true,duration_ms:10000
    };
    const selection = {startMs:1000,durationMs:3000};
    assert.equal(validateLicensedTrack(track,selection),true);
    assert.equal(validateLicensedTrack({...track,rights_revoked_at:new Date()},selection),false);
    assert.equal(validateLicensedTrack({...track,ads_allowed:false},selection),false);
    assert.equal(validateLicensedTrack({...track,license_expires_at:new Date('2020-01-01')},selection),false);
    assert.equal(validateLicensedTrack(track,{startMs:9000,durationMs:3000}),false);
    for (const key of ['../.env','reels/videos/abc.mp3','music/tracks/../../secret.mp3','music/tracks/a b.mp3']) {
        assert.equal(isPrivateMusicKey(key,'audio'),false);
    }
});

test('preview requests cannot exceed the bounded audio response', () => {
    assert.deepEqual(planPreviewRange('bytes=0-511999',900000), {start:0,end:511999,length:512000,size:900000});
    assert.equal(planPreviewRange('bytes=0-',500000).length,500000);
    assert.equal(planPreviewRange(undefined,900000).length,512000);
    for(const range of ['bytes=-5','bytes=0-999,1000-1999','bytes=aaa-','bytes=900-800','bytes=9999999-']) {
        assert.equal(planPreviewRange(range,900000),null);
    }
    assert.equal(planPreviewRange('bytes=0-',5000000),null);
});

async function mixOne(dir, hasOriginalAudio) {
    const video = path.join(dir, hasOriginalAudio?'withaudio.mp4':'silent.mp4');
    const music = path.join(dir,'music.mp3');
    const output = path.join(dir,hasOriginalAudio?'withmusic.mp4':'musicadded.mp4');
    const videoInput = [ '-hide_banner','-loglevel','error','-y',
        '-f','lavfi','-i','color=c=black:s=180x320:r=24:d=2' ];
    if (hasOriginalAudio) videoInput.push('-f','lavfi','-i','sine=frequency=900:duration=2');
    await execFileAsync('ffmpeg',[...videoInput,'-t','2', '-c:v','libx264','-preset','ultrafast',
        ...(hasOriginalAudio?['-c:a','aac']:['-an']),video],{timeout:25000});
    const select={startMs:0,durationMs:2000,musicVolume:80,originalVolume:60};
    const parts=musicTranscodeInputArgs(select,music,hasOriginalAudio);
    await execFileAsync('ffmpeg',['-hide_banner','-loglevel','error','-y',
        '-i',video,...parts.inputArgs,'-t','2',...parts.mappingArgs,
        '-c:v','libx264','-preset','ultrafast','-c:a','aac','-b:a','96k',output],{timeout:25000});
    const {stdout}=await execFileAsync('ffprobe',[
        '-v','error','-show_entries','stream=codec_type:format=duration', '-of','json',output
    ]);
    const probe=JSON.parse(stdout);
    assert.ok(probe.streams.some(s=>s.codec_type==='audio'));
    assert.ok(probe.streams.some(s=>s.codec_type==='video'));
    assert.ok(Number(probe.format.duration)>=1.8 && Number(probe.format.duration)<=2.3);
    assert.ok((await fs.stat(output)).size < 50_000_000);
}

test('FFmpeg mixes selected music into silent and voiced Reels offline', {timeout:90000}, async () => {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-music-stage2-'));
    try {
        await execFileAsync('ffmpeg',['-hide_banner','-loglevel','error','-y',
            '-f','lavfi','-i','sine=frequency=300:duration=3','-q:a','5',path.join(dir,'music.mp3')],{timeout:25000});
        await mixOne(dir,false);
        await mixOne(dir,true);
    } finally { await fs.rm(dir,{recursive:true,force:true}); }
});
