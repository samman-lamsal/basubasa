"use strict";
const { test }=require("node:test");
const assert=require("node:assert/strict");
const {responseReference,reelMediaFields,postMediaFields}=require("../services/mediaPlaybackReference");
const id="11111111-1111-4111-8111-111111111111";
const BASE=(process.env.PUBLIC_BASE_URL||"https://basubasa.com").replace(/\/+$/,'');
test("private R2 URLs require bearer and never embed a JWT",()=>{
 const out=responseReference({id,url:`${BASE}/api/media/public/${id}`,isPrivate:true});
 assert.equal(out.url,`${BASE}/api/media/private/${id}`);
 assert.equal(out.authRequired,true);
 assert.equal(out.transport,"bearer-fetch");
 assert.ok(!/token|eyJ|Bearer/i.test(out.url));
});
test("public R2 remains public; private local requires authorization",()=>{
 const publicUrl=`${BASE}/api/media/public/${id}`;
 assert.deepEqual(responseReference({id,url:publicUrl,isPrivate:false}),{url:publicUrl,authRequired:false,transport:"public"});
 const localUrl=`${BASE}/media/posts/images/${id}.webp`;
 const priv=responseReference({id,url:localUrl,isPrivate:true});
 assert.equal(priv.url,localUrl);assert.equal(priv.authRequired,true);
});
test("unknown private URL fails closed and null media does not claim private fetch",()=>{
 assert.equal(responseReference({id,url:'https://outside.invalid/asset.webp',isPrivate:true}).url,null);
 assert.equal(postMediaFields({media_id:null,media_url:null},true).mediaUrl,null);
 assert.equal(reelMediaFields({id,storageProvider:'r2',objectKey:`reels/videos/${id}.mp4`},true).requiresAuth,true);
});
