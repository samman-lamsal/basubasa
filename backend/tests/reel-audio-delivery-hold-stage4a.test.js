"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root=path.resolve(__dirname,'..');
const modulePath=path.join(root,'services/reelAudioDeliveryHold.js');

function loadWithFlag(flag){
  const old=process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
  if(flag===undefined) delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
  else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=flag;
  try {delete require.cache[require.resolve(modulePath)];return require(modulePath);}
  finally{
    if(old===undefined)delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
    else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=old;
    delete require.cache[require.resolve(modulePath)];
  }
}

test('delivery hold is OFF by default and only enabled by explicit flag',()=>{
  assert.equal(loadWithFlag(undefined).deliveryHoldClause('m'),'');
  assert.equal(loadWithFlag('0').deliveryHoldClause('m'),'');
  assert.equal(loadWithFlag('true').deliveryHoldClause('m'),'');
  assert.equal(loadWithFlag('1').enabled,true);
});

test('blocked statuses only target original video media ID; pending/dismissed are not blocked',()=>{
  const sql=loadWithFlag('1').deliveryHoldClause('m');
  assert.match(sql,/source_video_media_id = m\.id/);
  for(const status of ['mute_queued','rendered','muted','appeal_pending','appeal_rejected'])
    assert.ok(sql.includes(`'${status}'`),status);
  assert.ok(!sql.includes("'pending'"));
  assert.ok(!sql.includes("'dismissed'"));
  assert.throws(()=>loadWithFlag('1').deliveryHoldClause('other'));
});

test('media delivery gates are wired on public, private, owner-preview and local paths',()=>{
  const gates={
    'services/publicMediaAccess.js':1,
    'services/privateR2Access.js':1,
    'routes/media.js':2,
    'routes/localMediaAuth.js':1
  };
  for (const [filename,count] of Object.entries(gates)){
    const src=fs.readFileSync(path.join(root,filename),'utf8');
    const matches=src.match(/\$\{deliveryHoldClause\(["']m["']\)\}/g)||[];
    assert.equal(matches.length,count,filename);
  }
});

test('media URL issuance remains guarded; no claim of immediate signed-URL revocation',()=>{
  const src=fs.readFileSync(path.join(root,'routes/media.js'),'utf8');
  assert.match(src,/const publicSafety = await pool\.query/);
  assert.match(src,/createSignedReadUrl/);
  // Previously issued signed URLs remain valid until expiry or remote object revocation.
});
