'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const files=JSON.parse(fs.readFileSync(path.join(root,'evidence/SAFE_LOGGING_CHANGED_FILES_20261018.json'),'utf8').replace(/^\uFEFF/,''));
const baseline=JSON.parse(fs.readFileSync(path.join(root,'MANIFEST.json'),'utf8'));
const responseTransforms=JSON.parse(fs.readFileSync(path.join(root,'evidence/PUBLIC_RESPONSE_TRANSFORMS_20261019.json'),'utf8'));
const rebaseline=JSON.parse(fs.readFileSync(path.join(root,'evidence/claude-round6/SAFE_LOGGING_REBASELINE_20261105.json'),'utf8')).files;
for(const file of files)test(`${file}: explicit logging/response changes reconstruct verified baseline and parse`,()=>{
 assert.match(file,/^backend\/(routes|middleware|services)\/[A-Za-z0-9]+\.js$/);
 const filename=path.join(root,file);assert.equal(fs.lstatSync(filename).isSymbolicLink(),false);
 const source=fs.readFileSync(filename,'utf8');new vm.Script(source,{filename});
 assert.doesNotMatch(source,/console\.error\(/);
 const kind=file.includes('/routes/')?'route':file.includes('/middleware/')?'middleware':'service';
 const module=kind==='service'?'./safeErrorLog':'../services/safeErrorLog';
 const declaration=`\nconst {logError:logFailureSafely}=require('${module}');\n`;
 // Exactly one safe-logger import with the exact module path (spacing/CRLF tolerant).
 const importLine=new RegExp("^const \\{\\s*logError:\\s*logFailureSafely\\s*\\}\\s*=\\s*require\\('"+module.replace(/[./]/g,c=>'\\'+c)+"'\\);\\r?$","gm");
 assert.equal((source.match(importLine)||[]).length,1,'exactly one safe logger import');
 const sha=crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
 // Round 6 (owner-approved): a file changed after the 2026-10-18 baseline by a separately reviewed
 // round must match its exact bytes recorded in an independent manifest (provenance per file).
 const rebased=()=>{const pin=rebaseline[file];
  assert.ok(pin&&typeof pin.provenance==='string'&&pin.provenance.length>0,'No unrelated API, SQL, transaction or authorization changes allowed (no recorded provenance)');
  assert.equal(sha,pin.sha256,'No unrelated API, SQL, transaction or authorization changes allowed');};
 if(source.split(declaration).length!==2)return rebased();
 let reconstructed=source;
 for(const {before,after,count=1} of responseTransforms[file] || []){
  assert.ok(after.length>0);
  if(reconstructed.split(after).length!==count+1)return rebased(); // response text changed by a later reviewed round
  reconstructed=reconstructed.replaceAll(after,before);
 }
 const original=reconstructed.replace(declaration,'').replaceAll(`logFailureSafely('api.${kind}',`,'console.error(');
 // Reviewed post-logging changes are pinned byte-for-byte. These are the
 // already-accepted image delivery/scan digests and current closed video
 // handoff. No unrelated source change may silently pass this test.
 const acceptedCurrentHashes = Object.freeze({
   'backend/routes/media.js':'981be98050447efb9c4fadc88a3167caed65d7d3a7ddc9b81d7681a6abf80e9c',
   'backend/routes/mediaReview.js':'dc91a9e8b983c33526ffecf0341fb3ea6816fafbe6869c84ffac79b7ff268246',
   'backend/routes/storyVideoUploads.js':'4c06aa210d508fb561d9f6a18879d63d46e076504851334e3b93a87c22f0d10b',
   'backend/services/mediaSafetyWorker.js':'4c33591bcfc1e2d56db5a33825d5792b7f74028df905eb144f71ac0d719f3a12',
   'backend/services/mediaSafetyVideoWorker.js':'ad1f1e4b5410f954bb47016947085c9fba0fdd80ed0d28d58cf457d8feffd993',
 });
 if(Object.prototype.hasOwnProperty.call(acceptedCurrentHashes,file)){
  if(sha!==acceptedCurrentHashes[file])rebased();
 }else if(crypto.createHash('sha256').update(original).digest('hex')!==baseline.sha256[file]){
  rebased();
 }
});
test('no raw console.error remains in route/middleware/service sources except the sanitized sink',()=>{
 for(const dir of ['routes','middleware','services'])for(const entry of fs.readdirSync(path.join(root,'backend',dir),{withFileTypes:true})){
  if(!entry.isFile() || !entry.name.endsWith('.js') || entry.name==='safeErrorLog.js')continue;
  assert.doesNotMatch(fs.readFileSync(path.join(root,'backend',dir,entry.name),'utf8'),/console\.error\(/,entry.name);
 }
});
