'use strict';
// INACTIVE DSR preview-only cryptographic packaging. No DB, filesystem, storage,
// HTTP, scheduling, stage-4 writer, or release integration.
// This is NOT evidence of full-export completeness or disclosure approval.
const crypto = require('node:crypto');
const {validId} = require('./dsrExportEnvelope');
function keyFromEnv(value) {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value))
    throw new Error('DSR preview encryption key unavailable');
  return Buffer.from(value, 'hex');
}
const {CATEGORY_PLAN} = require('./dsrAccountSnapshotV1');
const {SCHEMA, MAX_TOTAL_ROWS, MAX_TOTAL_BYTES, PART_TARGET_BYTES} = require('./dsrScopedPagedPreview');
const VERSION = 'basubasa-dsr-scoped-multipart-preview-v1';
const COVERAGE = 'scoped_core_only_not_full';
const MAX_PARTS = 256;
const HEX64 = /^[0-9a-f]{64}$/i;
const categoryNames = Object.keys(CATEGORY_PLAN);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
class DsrMultipartPreviewError extends Error {
  constructor(){super('Invalid or unauthorized scoped DSR multipart preview');this.name='DsrMultipartPreviewError';}
}
function refuse(){throw new DsrMultipartPreviewError();}
function integer(value,min,max){return Number.isSafeInteger(value)&&value>=min&&value<=max;}
function identical(a,b){return typeof a==='string'&&a.toLowerCase()===b.toLowerCase();}
function categorySummary(manifest,parts,totalRows,totalBytes){
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest) ||
     Object.keys(manifest).length!==categoryNames.length ||
     !Array.isArray(parts)||parts.length>MAX_PARTS||
     !integer(totalRows,1,MAX_TOTAL_ROWS)||!integer(totalBytes,0,MAX_TOTAL_BYTES)) refuse();
  const categoryRows = Object.create(null);
  for (const name of categoryNames){
    const info=manifest[name];
    if(!info || typeof info!=='object' || info.table!==CATEGORY_PLAN[name].table ||
       !integer(info.rows,0,MAX_TOTAL_ROWS) || !HEX64.test(info.sha256)) refuse();
    categoryRows[name]=0;
  }
  if(manifest.account.rows!==1 || categoryNames.reduce((sum,k)=>sum+manifest[k].rows,0)!==totalRows) refuse();
  let bytes=0,lastCategory=-1;
  for(let i=0;i<parts.length;i++){
    const p=parts[i],idx=p && categoryNames.indexOf(p.category);
    if(!p||p.index!==i||idx<0||idx<lastCategory||
       !integer(p.rows,1,MAX_TOTAL_ROWS)||!integer(p.bytes,1,PART_TARGET_BYTES)||
       !HEX64.test(p.sha256)) refuse();
    lastCategory=idx;bytes+=p.bytes;categoryRows[p.category]+=p.rows;
  }
  if(bytes!==totalBytes||categoryNames.some(k=>categoryRows[k]!==manifest[k].rows))refuse();
}
function aad(scope,requestId,accountId,extra='') {
  return Buffer.from(JSON.stringify([VERSION,scope,requestId.toLowerCase(),accountId.toLowerCase(),extra]),'utf8');
}
function encrypt(secret,plaintext,associated){
  const nonce=crypto.randomBytes(12);
  const c=crypto.createCipheriv('aes-256-gcm',secret,nonce);
  c.setAAD(associated);
  const ciphertext=Buffer.concat([c.update(plaintext),c.final()]);
  return {nonce,authTag:c.getAuthTag(),ciphertext};
}
function decrypt(secret,value,associated,max){
  if(!value||!Buffer.isBuffer(value.nonce)||value.nonce.length!==12||
     !Buffer.isBuffer(value.authTag)||value.authTag.length!==16||
     !Buffer.isBuffer(value.ciphertext)||value.ciphertext.length<1||value.ciphertext.length>max)refuse();
  const d=crypto.createDecipheriv('aes-256-gcm',secret,value.nonce);
  d.setAAD(associated);d.setAuthTag(value.authTag);
  // update() may have produced unauthenticated plaintext before final() checks
  // the GCM tag. Clear these temporary buffers even on a tag failure.
  let head,tail;
  try{
    head=d.update(value.ciphertext);
    tail=d.final();
    return Buffer.concat([head,tail]);
  }finally{
    head?.fill(0);
    tail?.fill(0);
  }
}
function parsePart(buffer,p,requestId,accountId){
  let v;
  try{v=JSON.parse(buffer.toString('utf8'));}catch(_){refuse();}
  if(!v||v.schema!==SCHEMA||!identical(v.requestId,requestId)||
     !identical(v.accountId,accountId)||v.category!==p.category||
     v.partIndex!==p.index||!Array.isArray(v.rows)||v.rows.length!==p.rows)refuse();
}
function sealScopedMultipartPreview({preview,key}={}){
  if(!preview||preview.schema!==SCHEMA||preview.coverage!==COVERAGE||
     preview.ready!==false||preview.scopeComplete!==false||preview.previewOnly!==true||
     !validId(preview.requestId)||!validId(preview.accountId))refuse();
  categorySummary(preview.manifest,preview.parts,preview.totalRows,preview.totalBytes);
  const secret=keyFromEnv(key===undefined?process.env.BASUBASA_DSR_EXPORT_KEY_HEX:key);
  let manifestBytes;
  try {
  // Verify plaintext part bodies before cryptographic packaging; NEVER output them.
  const descriptors=preview.parts.map(p=>{
    if(!Buffer.isBuffer(p.plaintext)||p.plaintext.length!==p.bytes||
       sha(p.plaintext)!==p.sha256)refuse();
    parsePart(p.plaintext,p,preview.requestId,preview.accountId);
    return {index:p.index,category:p.category,rows:p.rows,bytes:p.bytes,sha256:p.sha256};
  });
  const manifest={version:VERSION,sourceSchema:SCHEMA,coverage:COVERAGE,
    requestId:preview.requestId,accountId:preview.accountId,previewOnly:true,
    scopeComplete:false,ready:false,manifest:preview.manifest,
    parts:descriptors,totalRows:preview.totalRows,totalBytes:preview.totalBytes};
  manifestBytes=Buffer.from(JSON.stringify(manifest),'utf8');
  if(manifestBytes.length>64*1024)refuse();
  const digest=sha(manifestBytes);
  const sealedManifest=encrypt(secret,manifestBytes,aad('manifest',preview.requestId,preview.accountId));
  const sealedParts=preview.parts.map(p=>({index:p.index,category:p.category,
    ...encrypt(secret,p.plaintext,aad('part',preview.requestId,preview.accountId,
      JSON.stringify([digest,p.index,p.category])))}));
  return {version:VERSION,requestId:preview.requestId,accountId:preview.accountId,
    previewOnly:true,scopeComplete:false,ready:false,manifest:sealedManifest,parts:sealedParts};
  } finally {
    manifestBytes?.fill(0);
    secret.fill(0);
    // Input parts belong to the caller; the integrated workflow clears them.
  }
}
function openScopedMultipartPreview({package:pkg,requestId,accountId,key}={}){
  if(!pkg||pkg.version!==VERSION||pkg.previewOnly!==true||pkg.scopeComplete!==false||
     pkg.ready!==false||!validId(requestId)||!validId(accountId)||
     !identical(pkg.requestId,requestId)||!identical(pkg.accountId,accountId)||
     !Array.isArray(pkg.parts)||pkg.parts.length>MAX_PARTS)refuse();
  const secret=keyFromEnv(key===undefined?process.env.BASUBASA_DSR_EXPORT_KEY_HEX:key);
  let manifestBytes;
  const parts=[];
  try{
    manifestBytes=decrypt(secret,pkg.manifest,aad('manifest',requestId,accountId),64*1024);
    const manifest=JSON.parse(manifestBytes.toString('utf8'));
    if(!manifest||manifest.version!==VERSION||manifest.sourceSchema!==SCHEMA||
       manifest.coverage!==COVERAGE||manifest.previewOnly!==true||
       manifest.scopeComplete!==false||manifest.ready!==false||
       !identical(manifest.requestId,requestId)||!identical(manifest.accountId,accountId)||
       !Array.isArray(manifest.parts)||manifest.parts.length!==pkg.parts.length)refuse();
    categorySummary(manifest.manifest,manifest.parts,manifest.totalRows,manifest.totalBytes);
    const manifestDigest=sha(manifestBytes);
    for(let i=0;i<pkg.parts.length;i++){
      const p=pkg.parts[i],info=manifest.parts[i];
      if(!p||p.index!==i||p.category!==info.category)refuse();
      let plaintext;
      try{
        plaintext=decrypt(secret,p,aad('part',requestId,accountId,
          JSON.stringify([manifestDigest,i,p.category])),PART_TARGET_BYTES);
        if(plaintext.length!==info.bytes||sha(plaintext)!==info.sha256)refuse();
        parsePart(plaintext,info,requestId,accountId);
        parts.push({index:i,category:info.category,rows:info.rows,plaintext});
        plaintext=null; // The caller owns and must clear successfully returned parts.
      }finally{
        plaintext?.fill(0); // Clear current part even if post-GCM checks fail.
      }
    }
    return {version:VERSION,previewOnly:true,scopeComplete:false,ready:false,
      requestId,accountId,manifest:manifest.manifest,parts,
      totalRows:manifest.totalRows,totalBytes:manifest.totalBytes};
  }catch(_){
    // No plaintext is ever returned on a partial failure. Clear earlier parts too.
    for(const p of parts) p.plaintext.fill(0);
    refuse();
  }finally{
    manifestBytes?.fill(0);
    secret.fill(0);
  }
}
module.exports={sealScopedMultipartPreview,openScopedMultipartPreview,DsrMultipartPreviewError,VERSION,MAX_PARTS};
