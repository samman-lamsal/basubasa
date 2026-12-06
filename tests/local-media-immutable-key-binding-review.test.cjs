'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname,'..');
const local = fs.readFileSync(path.join(root,'backend/routes/localMediaAuth.js'),'utf8');
const access = fs.readFileSync(path.join(root,'backend/services/publicMediaAccess.js'),'utf8');
const mediaPublicUrl = require('../backend/services/mediaPublicUrl');
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const base = (key,idArg=id)=>({id:idArg,storage_provider:'local',object_key:key});

test('all four canonical local categories emit the current media ID only',()=>{
    for(const key of [`posts/images/${id}.webp`,`avatars/${id}.webp`,
        `reels/videos/${id}.mp4`,`reels/thumbnails/${id}.webp`]){
        assert.equal(mediaPublicUrl(base(key)),`https://basubasa.com/media/${key}`);
    }
});
test('cross-media UUID substitution is not eligible for a generated local media URL',()=>{
    assert.throws(()=>mediaPublicUrl(base(`avatars/${other}.webp`)),/Invalid local media key/);
});
test('an invalid media ID cannot authorize an otherwise canonical-looking local key',()=>{
    assert.throws(()=>mediaPublicUrl(base(`avatars/${id}.webp`,'not-an-id')),/Invalid local media key/);
});
test('category extension mismatch and appended query/path are rejected',()=>{
    for (const key of [`reels/videos/${id}.webp`,`posts/images/${id}.mp4`,
        `avatars/${id}.webp?token=anything`, `avatars/${id}.webp/extra`]){
        assert.throws(()=>mediaPublicUrl(base(key)),/Invalid local media key/);
    }
});
test('actual Express local authorization binds the requested category, object UUID, and extension',()=>{
    // Route validates requested URI path against canonical category and extension
    assert.match(local,/MEDIA_PATH/);
    assert.match(local,/category === "reels\/videos" && extension !== "mp4"/);
    assert.match(local,/category !== "reels\/videos" && extension !== "webp"/);
    // Route delegates to findAuthorizedMedia for 'local' scope
    assert.match(local,/findAuthorizedMedia\(match\[2\],req\.user\?\.id \|\| null,'local'\)/);
    // Route enforces exact match between requested key and authorized media row
    assert.match(local,/media && media\.object_key === key/);
    // Unified query enforces immutable canonical object_key per purpose
    assert.match(access,/m\.object_key = 'posts\/images\/' \|\| m\.id::text \|\| '\.webp'/);
    assert.match(access,/m\.object_key = 'avatars\/' \|\| m\.id::text \|\| '\.webp'/);
    assert.match(access,/m\.object_key = 'reels\/videos\/' \|\| m\.id::text \|\| '\.mp4'/);
    assert.match(access,/m\.object_key = 'reels\/thumbnails\/' \|\| m\.id::text \|\| '\.webp'/);
});
test('route still defaults to closed and does not expose R2 via the local file gate',()=>{
    assert.match(local,/process\.env\.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL === "1"/);
    assert.match(local,/process\.env\.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL !== "1"\) return res\.sendStatus\(403\)/);
    // Storage provider is strictly bound to local scope
    assert.match(access,/scope === 'local'/);
    assert.match(access,/m\.storage_provider = 'local'/);
    assert.match(access,/m\.storage_provider = 'r2'/);
});
