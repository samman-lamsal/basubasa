'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ids = [1,2,3,4].map(n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`);

function fixture(kind) {
  const events = [];
  const filename = path.join(__dirname, '..', 'backend', 'services',
    kind === 'reel' ? 'r2AttestedReelRouteReview.js' : 'r2AttestedStoryVideoRouteReview.js');
  const source = fs.readFileSync(filename, 'utf8');
  const module = {exports:{}};
  const bytes = Buffer.alloc(100, 1);
  const io = {async open() {
    events.push('file');
    return {async stat(){return {isFile:()=>true,size:100};},
      async read(buffer,offset,length,position){
        const n=Math.min(length,Math.max(0,bytes.length-position));
        bytes.copy(buffer,offset,position,position+n);return {bytesRead:n};
      },async close(){events.push('close');}};
  }};
  const coordinator = async args => {events.push('coordinator');return args;};
  vm.runInNewContext(source, {module,exports:module.exports,process:{env:{}},
    require(name) {
      if(name === 'node:crypto') return crypto;
      if(name === 'node:fs/promises') return io;
      if(name === 'node:fs') return {constants:fs.constants};
      if(name === './boundedFileSnapshot') return require('../backend/services/boundedFileSnapshot');
      if(name.endsWith('r2AttestedReelPairAttachment_REVIEW_ONLY.cjs'))
        return {createAttestedReelPair:coordinator};
      if(name.endsWith('r2AttestedStoryVideoCompatibility_REVIEW_ONLY.cjs'))
        return {createAttestedStoryVideo:coordinator};
      throw Error('Unexpected dependency: '+name);
    }}, {filename});
  const forbidden = () => {events.push('external');throw Error('External access forbidden');};
  const args = {pool:{query:forbidden,connect:forbidden},
    r2:{uploadBuffer:forbidden,headObject:forbidden,getObject:forbidden},
    authenticatedAccountId:ids[0],authenticatedAccountType:'normal',durationMs:1000,
    authenticatedSessionId:ids[3],authenticatedAuthVersion:2,
    reelId:ids[1],videoMediaId:ids[2],thumbnailMediaId:ids[3],
    videoOutputPath:'synthetic-video',thumbnailOutputPath:'synthetic-thumbnail',
    videoSizeBytes:100,thumbnailSizeBytes:100,
    videoProbe:{width:720,height:1280,duration:1},thumbnailProbe:{width:100,height:100},
    insertReelAndRightsInTransaction:forbidden,
    mediaId:ids[2],outputPath:'synthetic-story',sizeBytes:100,
    processedProbe:{codec:'h264',width:720,height:1280,duration:1}};
  return {api:module.exports,args,events};
}

for(const kind of ['reel','story']) {
  for(const [label,patch] of [
    ['missing session',{authenticatedSessionId:undefined}],
    ['malformed session',{authenticatedSessionId:'invalid'}],
    ['non-string session',{authenticatedSessionId:{toString(){throw Error('must not coerce');}}}],
    ['missing version',{authenticatedAuthVersion:undefined}],
    ['string version',{authenticatedAuthVersion:'2'}],
    ['negative version',{authenticatedAuthVersion:-1}],
    ['fractional version',{authenticatedAuthVersion:0.5}],
    ['overflow version',{authenticatedAuthVersion:2147483648}],
    ['nonfinite version',{authenticatedAuthVersion:NaN}]
  ]) test(`${kind}: ${label} refuses before files, journal or coordinator`,async()=>{
    const f=fixture(kind);
    await assert.rejects(f.api.reviewAttach({...f.args,
      journal:{confirmAttachedInTransaction(){assert.fail('journal');}},...patch}),
      e=>e.code===(kind==='reel'?'R2_REEL_ROUTE_INVALID':'R2_STORY_VIDEO_ROUTE_INVALID'));
    assert.deepEqual(f.events,[]);
  });
  for(const version of [0,2147483647]) test(`${kind}: valid boundary auth version is preserved`,async()=>{
    const f=fixture(kind);
    const result=await f.api.reviewAttach({...f.args,authenticatedAuthVersion:version,
      journal:{confirmAttachedInTransaction(){assert.fail('journal');}}});
    assert.equal(result.authenticatedAuthVersion,version);
    assert.equal(result.authenticatedSessionId,f.args.authenticatedSessionId);
  });
  for(const journal of [undefined,null,{}]) {
    test(`${kind}: ${journal === undefined?'missing':journal === null?'null':'invalid'} journal refuses before any side effect`, async()=>{
      const f=fixture(kind);
      await assert.rejects(f.api.reviewAttach({...f.args,journal}),
        e=>e.code === (kind==='reel'?'R2_REEL_ROUTE_INVALID':'R2_STORY_VIDEO_ROUTE_INVALID'));
      assert.deepEqual(f.events,[]);
    });
  }
  test(`${kind}: explicit journal reaches coordinator unchanged; release remains closed`, async()=>{
    const f=fixture(kind);
    const journal=Object.freeze({confirmAttachedInTransaction(){throw Error('not called');}});
    const result=await f.api.reviewAttach({...f.args,journal,
      authenticatedSessionId:ids[3],authenticatedAuthVersion:2});
    assert.strictEqual(result.journal,journal);
    assert.equal(result.authenticatedSessionId,ids[3]);
    assert.equal(result.authenticatedAuthVersion,2);
    assert.strictEqual(result.pool,f.args.pool);
    assert.equal(f.events.filter(x=>x==='coordinator').length,1);
    assert.equal(f.events.includes('external'),false);
    assert.equal(f.api.isEnabledFor({cloudFirst:true,accountId:ids[0],accountType:'normal'}),false);
  });
}
