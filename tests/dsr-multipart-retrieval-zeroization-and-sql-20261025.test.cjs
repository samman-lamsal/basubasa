'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {CATEGORY_PLAN} = require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA} = require('../backend/services/dsrScopedPagedPreview');
const {sealScopedMultipartPreview,openScopedMultipartPreview} = require('../backend/services/dsrScopedEncryptedMultipartPreview');
const requestId='11111111-1111-4111-8111-111111111111';
const accountId='22222222-2222-4222-8222-222222222222';
const key='a2'.repeat(32);
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
function packageOfTwo(){
  const manifest={}; const parts=[];let totalRows=0,totalBytes=0;
  for(const [category,plan] of Object.entries(CATEGORY_PLAN)){
    const rows=category==='account'?[{id:accountId}]:category==='posts'?[{id:'synthetic',account_id:accountId}]:[];
    manifest[category]={table:plan.table,rows:rows.length,sha256:digest(Buffer.from(JSON.stringify(rows)))};
    if(rows.length){
      const plaintext=Buffer.from(JSON.stringify({schema:SCHEMA,requestId,accountId,category,partIndex:parts.length,rows}));
      parts.push({index:parts.length,category,rows:rows.length,bytes:plaintext.length,
        sha256:digest(plaintext),plaintext});totalBytes+=plaintext.length;totalRows+=rows.length;
    }
  }
  const sealed=sealScopedMultipartPreview({key,preview:{schema:SCHEMA,
    coverage:'scoped_core_only_not_full',requestId,accountId,ready:false,
    scopeComplete:false,previewOnly:true,manifest,parts,totalRows,totalBytes}});
  for(const part of parts) part.plaintext.fill(0);
  assert.equal(sealed.parts.length,2);
  return sealed;
}
test('later-part authentication failure clears earlier decrypt outputs and GCM pre-final buffers',()=>{
  const sealed=packageOfTwo();
  sealed.parts[1]={...sealed.parts[1],authTag:Buffer.alloc(16,0)};
  const rawConcat=Buffer.concat;
  const originalDecipher=crypto.createDecipheriv;
  const plaintextCopies=[],preFinalBuffers=[];
  try{
    Buffer.concat=function(buffers,...args){
      const result=rawConcat.call(Buffer,buffers,...args);
      plaintextCopies.push(result);
      return result;
    };
    crypto.createDecipheriv=function(...args){
      const decipher=originalDecipher.apply(this,args);
      const rawUpdate=decipher.update.bind(decipher);
      decipher.update=function(...params){
        const buffer=rawUpdate(...params);
        preFinalBuffers.push(buffer);
        return buffer;
      };
      return decipher;
    };
    assert.throws(()=>openScopedMultipartPreview({package:sealed,requestId,accountId,key}),
      /Invalid or unauthorized scoped DSR multipart preview/);
  }finally{
    Buffer.concat=rawConcat;
    crypto.createDecipheriv=originalDecipher;
  }
  assert(plaintextCopies.length>=2,'Manifest and first part must have been decrypted');
  assert(preFinalBuffers.length>=3,'Second part must reach unauthenticated GCM update');
  for(const buffer of [...plaintextCopies,...preFinalBuffers])
    assert(buffer.equals(Buffer.alloc(buffer.length,0)),'Temporary plaintext not wiped');
});
test('valid verification still returns plaintext to trusted caller (which must zero it)',()=>{
  const opened=openScopedMultipartPreview({package:packageOfTwo(),requestId,accountId,key});
  assert.equal(opened.ready,false);
  assert.equal(opened.parts.length,2);
  assert(opened.parts.every(p=>p.plaintext.length>0 && p.plaintext[0]!==0));
  for(const part of opened.parts) part.plaintext.fill(0);
});
test('retrieval SQL casts PG18 smallint columns to declared integer gateway shape',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../proposals/DSR_MULTIPART_AUTH_READ_REVIEW_ONLY.sql'),'utf8');
  assert.match(sql,/part_count\s+integer/);
  assert.match(sql,/part_index\s+integer/);
  assert.match(sql,/m\.part_count::integer/);
  assert.match(sql,/p\.part_index::integer/);
  assert.match(sql,/session_user\s*<>\s*'basubasa_dsr_export_reader'/);
  assert.match(sql,/current_setting\('basubasa\.dsr_multipart_retrieval_lab'/);
});
