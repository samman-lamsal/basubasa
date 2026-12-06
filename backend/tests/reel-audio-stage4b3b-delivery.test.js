'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const route=fs.readFileSync(path.join(root,'routes/media.js'),'utf8');
const pub=fs.readFileSync(path.join(root,'services/publicMediaAccess.js'),'utf8');
const priv=fs.readFileSync(path.join(root,'services/privateR2Access.js'),'utf8');
const hold=fs.readFileSync(path.join(root,'services/reelAudioDeliveryHold.js'),'utf8');
test('public signed-R2 delivery requires the latest moderator decision',()=>{
  const match=/const publicSafety = await pool\.query\(\s*`([\s\S]*?)`,\s*\[mediaId\]\s*\);/.exec(route);
  assert.ok(match,'Public safety SQL missing');
  assert.match(match[1],/SELECT review\.decision[\s\S]*?ORDER BY review\.created_at DESC, review\.id DESC[\s\S]*?LIMIT 1[\s\S]*?= 'approve'/);
  assert.doesNotMatch(match[1],/EXISTS \(\s*SELECT 1\s*FROM media_delivery_reviews review/);
  assert.match(route,/const media = await findPublicMedia\(/);
  assert.match(route,/if \(publicSafety\.rowCount !== 1\)/);
});
test('delivery hold is still required on all new public/media reference checks',()=>{
  assert.match(pub,/deliveryHoldClause\("m"\)/);
  assert.match(priv,/deliveryHoldClause\("m"\)/);
  assert.match(route,/\$\{deliveryHoldClause\("m"\)\}/);
  assert.match(hold,/'muted'/);
});
test('private follower playback also uses latest review',()=>{
  assert.match(priv,/ORDER BY review\.created_at DESC, review\.id DESC/);
  assert.match(priv,/= 'approve'/);
});
test('no public direct R2 presigned link for private accounts',()=>{
  assert.match(route,/if \(media\.owner_is_private === true && media\.purpose !== "avatar"\)/);
});
test('signed public URLs short-lived, route responses are not cached',()=>{
  assert.match(route,/router\.get\("\/public\/:mediaId"[\s\S]*?res\.set\("Cache-Control", "private, no-store"\)/);
  assert.match(route,/expiresIn:\s*60/);
});
test('source test never enables live replacement or touches R2',()=>{
  assert.doesNotMatch(route,/publishApprovedMutedReel\(/);
});
