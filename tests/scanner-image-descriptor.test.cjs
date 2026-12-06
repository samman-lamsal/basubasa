"use strict";
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const {createHash}=require('node:crypto');

const SOURCE=path.resolve(process.cwd(),'backend/services/mediaSafetyWorker.js');
const original= require('node:fs').readFileSync(SOURCE,'utf8');
function makeReader(root, fsAdapter=fs){
  const text=original.replace('const ROOT = "/var/www/basubasa-media";',`const ROOT = ${JSON.stringify(root)};`);
  assert.notEqual(text,original,'test root injection required');
  const module={exports:{}};
  const fakeRequire=(name)=>{
    if(name==='node:fs/promises')return fsAdapter;
    if(name.startsWith('node:'))return require(name);
    if(name==='../db')return {query:()=>{throw Error('unexpected DB operation')}};
    if(name==='./imageSafetyLimits')return {MAX_SCANNABLE_IMAGE_BYTES:25_000_000};
    if(name==='./reviewMediaStorageBinding')return {reviewMediaStorageBinding:()=>true};
    if(name==='./safeErrorLog')return {logError:()=>{}};
    if(name==='./mediaSafetyLeaseRecovery')return {recoverExpiredProcessingLeases:()=>{}};
    if(name==='./openaiModeration')return {moderateImageBuffer:()=>{}};
    throw Error('Unexpected dependency '+name);
  };
  vm.runInNewContext(text+'\nmodule.exports.__testReadImage=readImage;',
    {require:fakeRequire,module,Buffer,console,process,Date}, {filename:SOURCE});
  return module.exports.__testReadImage;
}
async function fixture(fn){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-image-read-'));
  try{
    const sub=path.join(root,'posts','images');await fs.mkdir(sub,{recursive:true});
    const file=path.join(sub,'00000000-0000-4000-8000-000000000001.webp');
    const bytes=Buffer.from('RIFF'+String.fromCharCode(16,0,0,0)+'WEBP'+ 'safe_private_image');
    await fs.writeFile(file,bytes);
    const media={status:'ready',deleted_at:null,account_status:'active',media_type:'image',mime_type:'image/webp',storage_provider:'local',object_key:'posts/images/00000000-0000-4000-8000-000000000001.webp',size_bytes:bytes.length};
    await fn({root,file,bytes,media});
  }finally{await fs.rm(root,{recursive:true,force:true})}
}
test('local image uses an opened descriptor and returns original exact bytes',async()=>fixture(async({root,media,bytes})=>{
  const reader=makeReader(root);
  const got=await reader(media);
  assert.deepEqual(got,bytes);
}));
test('outside-root final symlink is rejected',async()=>fixture(async({root,file,media})=>{
  const other=path.join(os.tmpdir(),'basubasa-image-outside-'+createHash('sha256').update(root).digest('hex').slice(0,16));
  await fs.writeFile(other,'do not scan this');
  try{await fs.unlink(file);await fs.symlink(other,file);await assert.rejects(makeReader(root)(media),/UnsafeLocalPath/)}
  finally{await fs.rm(other,{force:true})}
}));
test('inside-root final symlink cannot pass O_NOFOLLOW',async()=>fixture(async({root,file,media,bytes})=>{
  const another=path.join(root,'posts','images','another.webp');
  await fs.writeFile(another,bytes);await fs.unlink(file);await fs.symlink(another,file);
  await assert.rejects(makeReader(root)(media));
}));
test('symlink replacement after realpath cannot redirect scanner read',async()=>fixture(async({root,file,media,bytes})=>{
  const other=path.join(os.tmpdir(),'basubasa-swap-'+createHash('sha256').update(root).digest('hex').slice(0,16));
  await fs.writeFile(other,Buffer.alloc(bytes.length,0x41));
  let swapped=false;
  const adapter={...fs,async realpath(p){const resolved=await fs.realpath(p);if(p===file&&!swapped){swapped=true;await fs.unlink(file);await fs.symlink(other,file)}return resolved}};
  try {await assert.rejects(makeReader(root,adapter)(media)); assert.equal(swapped,true)}
  finally{await fs.rm(other,{force:true})}
}));
test('path replacement after open cannot cause new bytes to be scanned',async()=>fixture(async({root,file,media,bytes})=>{
  const replacement=Buffer.alloc(bytes.length,0x42);
  let swapped=false;
  const adapter={...fs, async open(p,flags){const handle=await fs.open(p,flags);if(p===file&&!swapped){swapped=true;await fs.rename(file,file+'.old');await fs.writeFile(file,replacement)}return handle}};
  try {
    const got=await makeReader(root,adapter)(media);
    assert.deepEqual(got,bytes);
  } catch(err) {
    assert.match(String(err),/LocalImageChangedDuringRead/);
  }
  assert.equal(swapped,true);
}));
test('R2 branch still uses only explicit attested reader',async()=>fixture(async({root,media})=>{
  const reader=makeReader(root);
  const r2={...media,storage_provider:'r2'};
  await assert.rejects(reader(r2),/R2 scanner receipt boundary unavailable/);
  const payload=Buffer.alloc(media.size_bytes,0x78);
  assert.deepEqual(await reader(r2,async()=>payload),payload);
}));

test('in-place file mutation during descriptor read fails closed',async()=>fixture(async({root,file,media})=>{
  let touched=false;
  const adapter={...fs, async open(p,flags){
    const handle=await fs.open(p,flags);
    if(p!==file)return handle;
    return {stat:()=>handle.stat(),close:()=>handle.close(),async readFile(){
      const out=await handle.readFile();
      await fs.appendFile(file,Buffer.from('mutated'));
      touched=true;
      return out;
    }};
  }};
  await assert.rejects(makeReader(root,adapter)(media),/LocalImageChangedDuringRead/);
  assert.equal(touched,true);
}));
