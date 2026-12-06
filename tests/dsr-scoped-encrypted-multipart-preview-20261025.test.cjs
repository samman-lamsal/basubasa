'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA}=require('../backend/services/dsrScopedPagedPreview');
const {sealScopedMultipartPreview,openScopedMultipartPreview}=require('../backend/services/dsrScopedEncryptedMultipartPreview');
const A='11111111-1111-4111-8111-111111111111';
const B='22222222-2222-4222-8222-222222222222';
const R='33333333-3333-4333-8333-333333333333';
const KEY='a1'.repeat(32);
const KEY2='b2'.repeat(32);
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function fixture(postCount=3001){
  const manifest={},parts=[];let totalRows=0,totalBytes=0;
  for(const [name,plan] of Object.entries(CATEGORY_PLAN)){
    let rows=[];
    if(name==='account')rows=[{id:A}];
    if(name==='posts')rows=Array.from({length:postCount},(_,i)=>({id:String(i),account_id:A,content:'synthetic '+i}));
    // Serialize in small parts; this is an envelope fixture, not a SQL reader.
    let count=0;
    for(let i=0;i<rows.length;i+=125){
      const slice=rows.slice(i,i+125);
      const plain=Buffer.from(JSON.stringify({schema:SCHEMA,requestId:R,accountId:A,
        category:name,partIndex:parts.length,rows:slice}));
      parts.push({index:parts.length,category:name,rows:slice.length,
        bytes:plain.length,sha256:sha(plain),plaintext:plain});
      totalBytes+=plain.length;count+=slice.length;
    }
    totalRows+=rows.length;
    manifest[name]={table:plan.table,rows:rows.length,sha256:sha(Buffer.from(JSON.stringify(rows)))};
  }
  return {schema:SCHEMA,coverage:'scoped_core_only_not_full',ready:false,
    scopeComplete:false,previewOnly:true,requestId:R,accountId:A,
    manifest,parts,totalRows,totalBytes};
}
function seal(p=fixture()){return sealScopedMultipartPreview({preview:p,key:KEY});}
function open(pkg=seal(),options={}){return openScopedMultipartPreview({package:pkg,requestId:R,accountId:A,key:KEY,...options});}
test('3001 posts encrypted into bounded distinct parts; nothing plaintext in package',()=>{
  const p=fixture();const s=seal(p);const o=open(s);
  assert.equal(p.manifest.posts.rows,3001);
  assert.equal(o.totalRows,3002);assert.equal(o.parts.length,p.parts.length);
  assert.equal(o.manifest.posts.rows,3001);assert.equal(s.ready,false);
  assert.equal(s.previewOnly,true);assert.equal(s.scopeComplete,false);
  assert(!Object.hasOwn(s,'manifestPlaintext'));
  assert(!JSON.stringify(s).includes('synthetic 1'));
  assert(s.parts.every(x=>!('plaintext' in x)));
  assert(s.parts.every(x=>!x.ciphertext.includes(Buffer.from('synthetic '))));
  assert.deepEqual(o.parts.map(x=>x.plaintext),p.parts.map(x=>x.plaintext));
});
test('each part receives independently randomized nonce',()=>{
  const p=fixture(375);const a=seal(p),b=seal(p);
  const nonces=new Set(a.parts.map(x=>x.nonce.toString('hex')));
  assert.equal(nonces.size,a.parts.length);
  assert.notDeepEqual(a.parts[0].ciphertext,b.parts[0].ciphertext);
  assert.notDeepEqual(a.manifest.nonce,b.manifest.nonce);
});
test('wrong account or request cannot open encrypted package',()=>{
  const s=seal(fixture(5));
  assert.throws(()=>open(s,{accountId:B}));
  assert.throws(()=>open(s,{requestId:B}));
});
test('wrong key and missing key fail closed',()=>{
  const s=seal(fixture(3));
  assert.throws(()=>open(s,{key:KEY2}));
  assert.throws(()=>open(s,{key:'not-a-key'}));
});
test('tampered payload, nonce and tag fail closed',()=>{
  const s=seal(fixture(5));
  for(const k of ['ciphertext','nonce','authTag']){
    const a={...s,parts:s.parts.map(x=>({...x}))};
    a.parts[0][k]=Buffer.from(a.parts[0][k]);a.parts[0][k][0]^=1;
    assert.throws(()=>open(a));
  }
});
test('tampered encrypted manifest rejects',()=>{
  const s=seal(fixture(3));
  const a={...s,manifest:{...s.manifest,ciphertext:Buffer.from(s.manifest.ciphertext)}};
  a.manifest.ciphertext[0]^=1;
  assert.throws(()=>open(a));
});
test('missing, duplicated, swapped, and extra parts reject',()=>{
  const s=seal(fixture(200));
  const variants=[
    {...s,parts:s.parts.slice(0,-1)},
    {...s,parts:[s.parts[0],s.parts[0],...s.parts.slice(2)]},
    {...s,parts:[s.parts[1],s.parts[0],...s.parts.slice(2)]},
    {...s,parts:[...s.parts,s.parts[0]]}
  ];
  for(const v of variants)assert.throws(()=>open(v));
});
test('export attestation flags cannot be elevated by callers',()=>{
  const p=fixture(3);p.ready=true;assert.throws(()=>seal(p));
  p.ready=false;p.scopeComplete=true;assert.throws(()=>seal(p));
  p.scopeComplete=false;p.previewOnly=false;assert.throws(()=>seal(p));
  p.previewOnly=true;p.coverage='full_export_approved';assert.throws(()=>seal(p));
});
test('cross-account body identity cannot be sealed',()=>{
  const p=fixture(3);const b=Buffer.from(p.parts[1].plaintext.toString().replace(A,B));
  p.parts[1]={...p.parts[1],plaintext:b,bytes:b.length,sha256:sha(b)};
  p.totalBytes=p.parts.reduce((n,x)=>n+x.bytes,0);
  assert.throws(()=>seal(p));
});
test('inconsistent manifest rows and category table rejected',()=>{
  const p=fixture(12);p.manifest.posts={...p.manifest.posts,rows:13};assert.throws(()=>seal(p));
  const q=fixture(12);q.manifest.posts={...q.manifest.posts,table:'sessions'};assert.throws(()=>seal(q));
});
test('reordered or truncated plaintext part refused even with recomputed checksum',()=>{
  const p=fixture(180);p.parts[1]={...p.parts[1],index:999};assert.throws(()=>seal(p));
  const q=fixture(180);q.parts[0]={...q.parts[0],plaintext:q.parts[0].plaintext.subarray(1)};
  q.parts[0].bytes=q.parts[0].plaintext.length;q.parts[0].sha256=sha(q.parts[0].plaintext);
  q.totalBytes=q.parts.reduce((n,x)=>n+x.bytes,0);assert.throws(()=>seal(q));
});
test('oversized part and total size fail without allocating massive data',()=>{
  const p=fixture(3);p.parts[0]={...p.parts[0],bytes:1024*1024+1};assert.throws(()=>seal(p));
  const q=fixture(3);q.totalBytes=32*1024*1024+1;assert.throws(()=>seal(q));
});
test('existing trusted writer cannot be called or promoted by preview',()=>{
  const path=require('node:path');
  const text=fs.readFileSync(path.join(__dirname,'../backend/services/dsrScopedEncryptedMultipartPreview.js'),'utf8');
  assert(!/require\(['"]\.\/dsrExportTrustedWriter/.test(text));
  assert(!/stageApprovedDsrExport\(/.test(text));
  const s=seal(fixture(1));assert.equal(s.ready,false);
});
