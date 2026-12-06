'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA}=require('../backend/services/dsrScopedPagedPreview');
const {sealScopedMultipartPreview,openScopedMultipartPreview}=require('../backend/services/dsrScopedEncryptedMultipartPreview');
const accountId='11111111-1111-4111-8111-111111111111',requestId='22222222-2222-4222-8222-222222222222',key='ab'.repeat(32);
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function preview(){
  const rows=[{id:accountId}],manifest={};
  for(const [category,plan] of Object.entries(CATEGORY_PLAN))manifest[category]={table:plan.table,rows:category==='account'?1:0,sha256:sha(Buffer.from(JSON.stringify(category==='account'?rows:[])))};
  const plaintext=Buffer.from(JSON.stringify({schema:SCHEMA,requestId,accountId,category:'account',partIndex:0,rows}));
  return {schema:SCHEMA,coverage:'scoped_core_only_not_full',requestId,accountId,previewOnly:true,scopeComplete:false,ready:false,
    manifest,parts:[{index:0,category:'account',rows:1,bytes:plaintext.length,sha256:sha(plaintext),plaintext}],totalRows:1,totalBytes:plaintext.length};
}
function capture(input,fault){
  const keys=[],manifests=[];let calls=0,result,error;
  const from=Buffer.from,cipher=crypto.createCipheriv;
  Buffer.from=function(value,...args){const b=from.call(Buffer,value,...args);
    if(value===key&&args[0]==='hex')keys.push(b);
    if(typeof value==='string'&&value.startsWith('{"version":"basubasa-dsr-scoped-multipart-preview-v1"'))manifests.push(b);
    return b;};
  crypto.createCipheriv=function(...args){calls++;if(fault===calls)throw Error('synthetic cipher failure');return cipher.apply(this,args);};
  try{result=sealScopedMultipartPreview({preview:input,key});}catch(e){error=e;}
  finally{Buffer.from=from;crypto.createCipheriv=cipher;}
  assert.equal(keys.length,1);for(const b of [...keys,...manifests])assert(b.equals(Buffer.alloc(b.length)));
  return {result,error,manifests};
}
test('successful sealing wipes temporary key/manifest while ciphertext remains decryptable',()=>{
  const input=preview(),out=capture(input);assert.equal(out.error,undefined);assert.equal(out.manifests.length,1);
  const opened=openScopedMultipartPreview({package:out.result,accountId,requestId,key});
  assert.deepEqual(opened.parts[0].plaintext,input.parts[0].plaintext);
  opened.parts[0].plaintext.fill(0);input.parts[0].plaintext.fill(0);
});
test('part validation failure wipes allocated key and returns no package',()=>{
  const input=preview();input.parts[0].plaintext[0]^=1;
  const out=capture(input);assert(out.error);assert.equal(out.result,undefined);assert.equal(out.manifests.length,0);input.parts[0].plaintext.fill(0);
});
test('manifest and later-part encryption failures wipe key/manifest without partial output',()=>{
  for(const at of [1,2]){const input=preview(),out=capture(input,at);assert.match(out.error.message,/synthetic cipher failure/);
    assert.equal(out.result,undefined);assert.equal(out.manifests.length,1);input.parts[0].plaintext.fill(0);}
});
