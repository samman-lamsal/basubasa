"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const coord=fs.readFileSync(path.join(root,'review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs'),'utf8');
const sql=fs.readFileSync(path.join(root,'review_proposals/20261017_r2_image_private_receipt_read_grant_REVIEW_ONLY.sql'),'utf8');
const confirm=fs.readFileSync(path.join(root,'backend/services/r2ImagePrivateReceiptReview.js'),'utf8');
test('media INSERT returns exact storage and private-delivery fields required by HTTP receipt',()=>{
  const fields=coord.slice(coord.indexOf('RETURNING id,owner_account_id'),coord.indexOf('`,\n            [attempt.mediaId'));
  for(const name of ['storage_provider','public_delivery_status','public_delivery_approved_at','created_at','purpose','owner_account_id']){
    assert.match(fields,new RegExp('\\b'+name+'\\b'));
    assert.match(confirm,new RegExp('\\b'+name+'\\b'));
  }
  assert.match(coord,/result\.rows\[0\]\.public_delivery_status !== 'pending'/);
  assert.match(coord,/result\.rows\[0\]\.public_delivery_approved_at !== null/);
});
test('review grant only adds read access to receipt columns for nonlogin worker',()=>{
  assert.match(sql,/GRANT SELECT \(storage_provider,public_delivery_status,public_delivery_approved_at\)/);
  assert.match(sql,/TO basubasa_r2_image_worker/);
  assert.doesNotMatch(sql,/GRANT\s+(UPDATE|INSERT|DELETE|ALL)\b/i);
  assert.match(sql,/NOT rolcanlogin AND NOT rolsuper/);
});
test('real source still keeps image writer disabled',()=>{
  const route=fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
  assert.match(route,/const RELEASE_APPROVED_IN_SOURCE = false/);
  assert.doesNotMatch(coord,/deleteObject\s*\(/);
});
