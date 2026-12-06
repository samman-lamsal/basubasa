'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const {publicR2KeyBinding}=require('../backend/services/publicR2KeyBinding.js');
const id='befa9e3e-fc14-4444-8e52-e694985e5201';
const other='f9b8644f-e5d5-4888-92e1-e0b53db10c07';
const specs=[
  ['post','image','image/webp','posts/images/','.webp','images'],
  ['avatar','image','image/webp','avatars/','.webp','images'],
  ['reel','video','video/mp4','reels/videos/','.mp4','reels'],
  ['reel','image','image/webp','reels/thumbnails/','.webp','reels']
];
test('all four canonical public media kinds map to their approved exact keys and buckets',()=>{
  for(const [purpose,media_type,mime_type,prefix,suffix,kind] of specs){
    const key=prefix+id+suffix;
    const result=publicR2KeyBinding({id,purpose,media_type,mime_type,object_key:key});
    assert.equal(result?.kind,kind);
    assert.equal(result?.key,key);
    assert.equal(Object.isFrozen(result),true);
  }
});
test('cannot sign another media UUID even if prefix and MIME are valid',()=>{
  for(const [purpose,media_type,mime_type,prefix,suffix] of specs)
    assert.equal(publicR2KeyBinding({id,purpose,media_type,mime_type,object_key:prefix+other+suffix}),null);
});
test('purpose substitution or wrong media type never returns an R2 signing capability',()=>{
  for(const [purpose,media_type,mime_type,prefix,suffix] of specs){
    const row={id,purpose,media_type,mime_type,object_key:prefix+id+suffix};
    assert.equal(publicR2KeyBinding({...row,purpose:'story'}),null);
    assert.equal(publicR2KeyBinding({...row,media_type:'unknown'}),null);
    assert.equal(publicR2KeyBinding({...row,mime_type:'application/octet-stream'}),null);
  }
});
test('invalid IDs, prefixes, path traversal and noncanonical casing are rejected',()=>{
  const basic={id,purpose:'avatar',media_type:'image',mime_type:'image/webp'};
  for(const object_key of [`avatars/${other}.webp`,`avatars/../${id}.webp`,`avatars/${id.toUpperCase()}.webp`,`posts/images/${id}.webp`,`avatars/${id}.jpg`])
    assert.equal(publicR2KeyBinding({...basic,object_key}),null);
  for(const invalid of [null,{}, {...basic, id:'not-a-uuid',object_key:`avatars/${id}.webp`}])
    assert.equal(publicR2KeyBinding(invalid),null);
});
test('public SQL refuses keys not bound to m.id and binds purpose to the attachment type',()=>{
 const s=fs.readFileSync(path.join(root,'backend/services/publicMediaAccess.js'),'utf8').replace(/\r\n/g,'\n');
 for(const [purpose,media_type,mime_type,prefix,suffix] of specs){
  assert(s.includes(`m.purpose = '${purpose}' AND m.media_type = '${media_type}'`));
  assert(s.includes(`AND m.object_key = '${prefix}' || m.id::text || '${suffix}'`));
 }
 for(const text of ["m.purpose = 'post' AND EXISTS", "m.purpose = 'reel' AND EXISTS", "m.purpose = 'avatar' AND EXISTS"])
  assert(s.includes(text),`missing attachment-bound purpose: ${text}`);
 assert(s.includes('m.media_type,'));
});
test('public route denies misbound keys before creating signed R2 URLs',()=>{
 const s=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8').replace(/\r\n/g,'\n');
 const part=s.slice(s.indexOf('router.get("/public/:mediaId"'));
 // Current contract: no signed URL is ever created; the canonical key binding precedes the first R2 HEAD.
 assert(part.includes('const binding = publicR2KeyBinding(media)'));
 assert(part.indexOf('const binding = publicR2KeyBinding(media)')<part.indexOf('r2Storage.headObject'));
 assert(part.includes('if (!binding)'));
 assert(part.includes('const { kind, key } = binding'));
 assert(!part.includes('let kind = null'));
 assert(!s.includes('createSignedReadUrl'),'media.js never issues transferable signed R2 URLs');
});
test('no release switch opened, and private preview still requires matching full object keys',()=>{
 const s=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8').replace(/\r\n/g,'\n');
 assert(s.includes('process.env.BASUBASA_PUBLIC_R2_DELIVERY !== "1"'));
 // Private/owner previews (authenticatedR2Delivery) bind the full canonical object key to the media row
 // before any R2 read, then verify the scanned bytes.
 const preview=s.slice(s.indexOf('function authenticatedR2Delivery'),s.indexOf('router.get("/public/:mediaId"'));
 assert(preview.includes("router.get('/private/:mediaId', requireAuth, authenticatedR2Delivery('private'))"));
 assert(preview.includes("router.get('/r2/:mediaId', requireAuth, authenticatedR2Delivery('owner'))"));
 assert(preview.includes('const binding = publicR2KeyBinding(media);'));
 assert(preview.indexOf('if (!media || !binding) return missing();')<preview.indexOf('r2Storage.headObject(binding)'));
});
