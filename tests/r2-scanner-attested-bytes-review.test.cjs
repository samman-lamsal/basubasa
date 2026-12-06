'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {Readable}=require('node:stream');
const {makeRestrictedReceiptReader,readAttestedR2BytesForScan}=require('../review_proposals/r2ScannerAttestedBytes_REVIEW_ONLY.cjs');
const MEDIA='9a9a9a9a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER='8b8b8b8b-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const data=Buffer.from('confirmed-original-image-bytes');
const digest=crypto.createHash('sha256').update(data).digest('hex');
const etag='"abc-immutable-original"';
const media=()=>({id:MEDIA,owner_account_id:OWNER,storage_provider:'r2',status:'ready',deleted_at:null,
  purpose:'avatar',media_type:'image',mime_type:'image/webp',size_bytes:data.length,
  object_key:`avatars/${MEDIA}.webp`});
const proof=()=>({media_id:MEDIA,owner_account_id:OWNER,bucket_kind:'images',object_key:`avatars/${MEDIA}.webp`,
  expected_bytes:data.length,expected_sha256:digest,content_type:'image/webp',observed_etag:etag});
const okRole=()=>({rowCount:1,rows:[{role:'basubasa_r2_scan_receipt_reader',rolsuper:false,
 rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false,
 rolcanlogin:false,login:'basubasa_r2_scan_receipt_login',read_only:'on'}]});
function fixture(overrides={}){
  const p={...proof(),...overrides};let releases=0,reads=0,calls=[];
  const workerPool={connect:async()=>({query:async(sql,args)=>{
    if(sql==='BEGIN READ ONLY' || sql.startsWith('SET LOCAL ROLE') || sql==='COMMIT')return {rowCount:0};
    if(sql.includes('pg_catalog.pg_roles'))return okRole();
    assert.deepEqual(args,[MEDIA]);reads++;return {rowCount:1,rows:[p]};
  },release:()=>{releases++}})};
  const reader=makeRestrictedReceiptReader({workerPool,webPool:{}});
  const r2={headObject:async a=>{calls.push(['head',a]);return {ContentLength:data.length,ContentType:'image/webp',ETag:etag}},
    getObject:async a=>{calls.push(['get',a]);return {ContentLength:data.length,ContentType:'image/webp',ETag:etag,Body:Readable.from([data])}}};
  return {reader,r2,calls,reads:()=>reads,releases:()=>releases,p};
}
test('clean attached receipt leads to SHA-verified bytes for scanner',async()=>{
  const a=fixture();const result=await readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2});
  assert.deepEqual(result,data);assert.equal(a.releases(),1);assert.equal(a.reads(),1);
  assert.deepEqual(a.calls.map(x=>x[0]),['head','get','head']);
  assert.equal(a.calls[1][1].ifMatch,etag);
});
test('no web pool reuse or forged receipt reader allowed',async()=>{
  const pool={connect:async()=>{throw Error('unexpected')}};
  assert.throws(()=>makeRestrictedReceiptReader({workerPool:pool,webPool:pool}),/not attested/);
  const a=fixture();await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:{read:a.reader.read},r2:a.r2}),/not attested/);
  assert.equal(a.calls.length,0);
});
test('missing, wrong UUID, purpose and file size denied before R2',async()=>{
  for(const change of [{id:OWNER},{purpose:'something_else'},{size_bytes:data.length+1},{object_key:`avatars/${OWNER}.webp`},{deleted_at:new Date()}]){
    const a=fixture();await assert.rejects(readAttestedR2BytesForScan({media:{...media(),...change},receiptReader:a.reader,r2:a.r2}),/not attested/);
    assert.equal(a.calls.length,0);
  }
});
test('wrong journal SHA, media owner, key or content type denied before R2',async()=>{
  for(const p of [{expected_sha256:'not a sha'},{owner_account_id:MEDIA},{object_key:`avatars/${OWNER}.webp`},{content_type:'video/mp4'}]){
    const a=fixture(p);await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
    assert.equal(a.calls.length,0);
  }
});
test('HEAD ETag and MIME mismatch deny without any GET',async()=>{
  for(const head of [{ETag:'"replaced"'},{ContentType:'image/jpeg'},{ContentLength:data.length+1}]){
    const a=fixture();const original=a.r2.headObject;
    a.r2.headObject=async()=>({...await original({}),...head});
    await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
    assert.deepEqual(a.calls.map(x=>x[0]),['head']);
  }
});
test('conditional GET requires same ETag and content type',async()=>{
  for(const change of [{ETag:'"different"'},{ContentType:'application/octet-stream'}]){
    const a=fixture();const old=a.r2.getObject;
    a.r2.getObject=async req=>({...await old(req),...change});
    await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
  }
});
test('identical-size replacement bytes are denied by SHA, not just HEAD',async()=>{
  const a=fixture();a.r2.getObject=async req=>{a.calls.push(['get',req]);return {
    ContentLength:data.length,ContentType:'image/webp',ETag:etag,
    Body:Readable.from([Buffer.alloc(data.length,42)])};};
  await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
  assert.deepEqual(a.calls.map(x=>x[0]),['head','get']);
});
test('oversized or incomplete remote stream is denied',async()=>{
  for(const bytes of [Buffer.concat([data,Buffer.from('extra')]),data.subarray(0,data.length-1)]){
    const a=fixture();a.r2.getObject=async req=>{a.calls.push(['get',req]);return {
      ContentLength:data.length,ContentType:'image/webp',ETag:etag,Body:Readable.from([bytes])};};
    await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
  }
});
test('post-download HEAD replacement prevents passing bytes to scanner',async()=>{
  const a=fixture();let count=0;const old=a.r2.headObject;
  a.r2.headObject=async req=>{const h=await old(req);return ++count===2?{...h,ETag:'"replaced"'}:h;};
  await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
});
test('failed R2 request is not treated as content attestation',async()=>{
  const a=fixture();a.r2.getObject=async()=>{throw new Error('lost response')};
  await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:a.reader,r2:a.r2}),/not attested/);
});
test('separate SQL role check runs on each checkout; wrong role never reads receipt',async()=>{
  let checks=0,reads=0,released=0;
  const reader=makeRestrictedReceiptReader({webPool:{},workerPool:{connect:async()=>({
    query:async sql=>{if(sql==='BEGIN READ ONLY' || sql.startsWith('SET LOCAL ROLE') || sql==='COMMIT')return {rowCount:0};
     if(sql.includes('pg_catalog.pg_roles')){checks++;return {rowCount:1,rows:[{...okRole().rows[0],role:'web_app'}]};}
     reads++;return {rowCount:1,rows:[proof()]};},release:()=>{released++}})}});
  await assert.rejects(readAttestedR2BytesForScan({media:media(),receiptReader:reader,r2:fixture().r2}),/not attested/);
  assert.equal(checks,1);assert.equal(reads,0);assert.equal(released,1);
});
test('proposal is not imported by live workers, routes, or bootstrap',()=>{
  const src=path.resolve(__dirname,'../backend');
  for(const f of ['services/mediaSafetyWorker.js','services/mediaSafetyVideoWorker.js',
                  'routes/media.js','routes/mediaReview.js','services/r2Storage.js']){
    assert.doesNotMatch(fs.readFileSync(path.join(src,f),'utf8'),/r2ScannerAttestedBytes_REVIEW_ONLY/);
  }
  const code=fs.readFileSync(path.resolve(__dirname,'../review_proposals/r2ScannerAttestedBytes_REVIEW_ONLY.cjs'),'utf8');
  assert.doesNotMatch(code,/DeleteObject|\.deleteObject\(|PutObject|\.uploadFile\(|\.uploadBuffer\(/);
});
