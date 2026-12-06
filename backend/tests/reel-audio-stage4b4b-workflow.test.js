'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {available,assertCaseReady,runAudioWorkflowStep,LOCK_SQL,UNLOCK_SQL} = require('../services/reelAudioWorkflowCoordinator');
const ids = {caseId:crypto.randomUUID(),reel:crypto.randomUUID(),owner:crypto.randomUUID(),original:crypto.randomUUID(),muted:crypto.randomUUID()};
const flags = ['NODE_ENV','BASUBASA_REEL_AUDIO_STAGE4B4B_WORKFLOW_ENABLED',
    'BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED','BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED',
    'BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED','BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED'];
const active = {NODE_ENV:'test',BASUBASA_REEL_AUDIO_STAGE4B4B_WORKFLOW_ENABLED:'1',
    BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED:'1',BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED:'1',
    BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED:'1',BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED:'1'};
async function withEnv(mod,fn){const previous=Object.fromEntries(flags.map(f=>[f,process.env[f]]));
    for(const f of flags)process.env[f]=Object.hasOwn(mod,f)?mod[f]:active[f];
    try{return await fn();}finally{for(const f of flags)previous[f]===undefined?delete process.env[f]:process.env[f]=previous[f];}}
const row=(phase='prepare')=>({id:ids.caseId,status:phase==='prepare'?'mute_queued':'rendered',
    source_video_media_id:ids.original,muted_video_media_id:phase==='prepare'?null:ids.muted,
    owner_account_id:ids.owner,reel_owner_id:ids.owner,reel_id:ids.reel,
    video_media_id:ids.original,reel_deleted_at:null});
function mock({phase='prepare',taken=false,broken=null,unlock=true}={}){
    const calls=[];const state={released:null,prepareCalls:0,publishCalls:0};
    const record=broken||row(phase);
    const db={connect:async()=>({query:async(sql,params)=>{
        calls.push([sql,params]);
        if(sql===LOCK_SQL)return {rowCount:1,rows:[{acquired:!taken}]};
        if(sql===UNLOCK_SQL)return {rowCount:1,rows:[{released:unlock}]};
        if(sql.includes('stage4b4b-state'))return {rowCount:1,rows:[record]};
        throw Error('Unexpected query');
    },release:(err)=>{state.released=err||true;}})};
    const handlers={prepare:async(args)=>{state.prepareCalls++; assert.equal(args.caseId,ids.caseId);
        return {status:'rendered',publiclyReleased:false};},
        publish:async(args)=>{state.publishCalls++;assert.equal(args.caseId,ids.caseId);
            return {status:'muted',sourceRetained:true};}};
    const args={caseId:ids.caseId,phase,pool:db,r2:{},handlers,
        uploadVerified:async()=>{},cleanupUnreferenced:async()=>{}};
    return {calls,state,args};
}
test('disabled by default and only enabled in isolated test with all required phase flags',async()=>{
    for(const flag of flags){await withEnv({[flag]:'0'},async()=>{
        if(flag==='BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED'){
            assert.equal(available('prepare'),false);assert.equal(available('publish'),true);
        }else if(flag==='BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED'||flag==='BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED'){
            assert.equal(available('publish'),false);assert.equal(available('prepare'),true);
        }else{assert.equal(available('prepare'),false);assert.equal(available('publish'),false);}
    });}
    await withEnv({},async()=>{assert.equal(available('erase'),false);});
});
test('denies disabled actions before acquiring a database lock or accessing R2',async()=>{
    const m=mock();await withEnv({NODE_ENV:'production'},async()=>{
        await assert.rejects(runAudioWorkflowStep(m.args),/disabled/);assert.equal(m.calls.length,0);
    });
});
test('single queued case delegates to existing private preparation only',async()=>withEnv({},async()=>{
    const m=mock();const result=await runAudioWorkflowStep(m.args);
    assert.equal(result.status,'rendered');assert.equal(m.state.prepareCalls,1);
    assert.equal(m.state.publishCalls,0);assert.equal(m.calls[0][0],LOCK_SQL);
    assert.equal(m.calls.at(-1)[0],UNLOCK_SQL);assert.equal(m.state.released,true);
}));
test('rendered case delegates to existing reviewed publication only when explicitly requested',async()=>withEnv({},async()=>{
    const m=mock({phase:'publish'});const result=await runAudioWorkflowStep(m.args);
    assert.equal(result.status,'muted');assert.equal(m.state.publishCalls,1);
    assert.equal(m.state.prepareCalls,0);assert.equal(m.state.released,true);
}));
test('another worker holding the case lock causes a fail-closed response',async()=>withEnv({},async()=>{
    const m=mock({taken:true});await assert.rejects(runAudioWorkflowStep(m.args),/already processing/);
    assert.equal(m.state.prepareCalls,0);assert.equal(m.calls.length,1);
    assert.equal(m.state.released,true);
}));
test('stale pointers, other case stages and ownership mismatch deny both actions',async()=>withEnv({},async()=>{
    for(const [phase,change] of [['prepare',{video_media_id:ids.muted}],
        ['prepare',{status:'pending'}],['publish',{status:'appeal_pending'}],
        ['publish',{owner_account_id:crypto.randomUUID()}],
        ['publish',{muted_video_media_id:null}],['publish',{reel_deleted_at:new Date()}]]){
        const m=mock({phase,broken:{...row(phase),...change}});
        await assert.rejects(runAudioWorkflowStep(m.args));
        assert.equal(m.state.prepareCalls+m.state.publishCalls,0);
        assert.equal(m.calls.at(-1)[0],UNLOCK_SQL);
    }
}));
test('underlying failure still unlocks; failed unlock destroys the connection',async()=>withEnv({},async()=>{
    const m=mock();m.args.handlers.prepare=async()=>{throw new Error('Synthetic R2 failure');};
    await assert.rejects(runAudioWorkflowStep(m.args),/Synthetic R2 failure/);
    assert.equal(m.calls.at(-1)[0],UNLOCK_SQL);assert.equal(m.state.released,true);
    const lost=mock({unlock:false});await runAudioWorkflowStep(lost.args);
    assert.ok(lost.state.released instanceof Error);
}));
test('source has no public route, scheduler, deletion, or mutation-on-import',()=>{
    const src=fs.readFileSync(path.join(__dirname,'../services/reelAudioWorkflowCoordinator.js'),'utf8');
    assert.doesNotMatch(src,/router\.(post|put|patch|get)|setInterval\(|cron|deleteObject\(|unlink\(/i);
    assert.match(src,/NODE_ENV !== 'test'/);assert.match(src,/pg_try_advisory_lock/);
    assert.match(src,/pg_advisory_unlock/);assert.match(src,/prepareMutedRendition/);
    assert.match(src,/publishApprovedMutedReel/);
});
