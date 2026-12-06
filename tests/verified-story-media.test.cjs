'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Readable}=require('node:stream');
const {readVerifiedStoryRange}=require('../backend/services/verifiedStoryMedia');
const {InvalidMediaRange}=require('../backend/services/privateR2Range');
const id='11111111-1111-4111-8111-111111111111';
const data=Buffer.alloc(2*1024*1024+53,7);
const story={id,account_id:id,media_id:id,media_type:'video',mime_type:'video/mp4',
 object_key:`reels/videos/${id}.mp4`,size_bytes:data.length,scan_sha256:crypto.createHash('sha256').update(data).digest('hex')};
function storage(options={}){
 let heads=0,body,gets=0;const meta={ContentLength:data.length,ContentType:'video/mp4',ETag:'"test"'};
 const r2={async headObject(){heads++;return {...meta,...(heads===2?options.lastHead:options.head)};},
  async getObject(args){gets++;assert.equal(args.ifMatch,'"test"');assert(args.abortSignal instanceof AbortSignal);
   body=options.body||Readable.from(options.chunks||[options.bytes||data]);
   return {...meta,...options.get,Body:body};}};
 return {r2,get body(){return body;},get heads(){return heads;},get gets(){return gets;}};
}
test('whole video hashed but response capped to 1 MiB',async()=>{
 const s=storage();const r=await readVerifiedStoryRange({story,r2:s.r2});
 assert.equal(r.bytes.length,1024*1024);assert.equal(r.plan.partial,true);assert.deepEqual(r.bytes,data.subarray(0,1024*1024));
 assert.equal(s.heads,2);assert.equal(s.body.destroyed,true);
});
test('range crossing arbitrary upstream chunks and suffix range are exact',async()=>{
 for(const rangeHeader of ['bytes=50-120','bytes=-20']){
  const s=storage({chunks:[data.subarray(0,64),data.subarray(64,90),data.subarray(90)]});
  const r=await readVerifiedStoryRange({story,r2:s.r2,rangeHeader});
  assert.deepEqual(r.bytes,data.subarray(r.plan.start,r.plan.end+1));
 }
});
for(const [name,options] of [
 ['same size replacement',{bytes:Buffer.alloc(data.length,9)}],
 ['short body',{bytes:data.subarray(1)}],['oversized body',{bytes:Buffer.concat([data,Buffer.from([0])])}],
 ['wrong MIME',{get:{ContentType:'text/plain'}}],['partial upstream',{get:{ContentRange:'bytes 0-1/2'}}],
 ['changed final ETag',{lastHead:{ETag:'"changed"'}}],['wrong GET ETag',{get:{ETag:'"changed"'}}]
])test(`${name} fails closed and destroys body`,async()=>{
 const s=storage(options);await assert.rejects(readVerifiedStoryRange({story,r2:s.r2}),{code:'STORY_MEDIA_BYTES_UNAVAILABLE'});
 assert.equal(s.body.destroyed,true);
});
for(const [name,patch] of [['missing digest',{scan_sha256:null}],['wrong canonical key',{object_key:`reels/videos/${crypto.randomUUID()}.mp4`}],['50 MB boundary',{size_bytes:50_000_000}],['unsupported type',{media_type:'audio'}]])
 test(`${name} denied before object I/O`,async()=>{
  const s=storage();await assert.rejects(readVerifiedStoryRange({story:{...story,...patch},r2:s.r2}),{code:'STORY_MEDIA_BYTES_UNAVAILABLE'});assert.equal(s.heads,0);
 });
test('invalid range is 416-class before object I/O',async()=>{
 const s=storage();await assert.rejects(readVerifiedStoryRange({story,r2:s.r2,rangeHeader:'bytes=999999999-'}),InvalidMediaRange);assert.equal(s.heads,0);
});
test('stalled object is aborted and destroyed',async()=>{
 const body=new Readable({read(){}});const s=storage({body});
 await assert.rejects(readVerifiedStoryRange({story,r2:s.r2,timeoutMs:20}),{code:'STORY_MEDIA_BYTES_UNAVAILABLE'});assert.equal(body.destroyed,true);
});
test('automatic-screened Story image uses same digest binding without human approval field',async()=>{
 const image=Buffer.from('small synthetic WebP');
 const media={...story,media_type:'image',mime_type:'image/webp',object_key:`posts/images/${id}.webp`,size_bytes:image.length,scan_sha256:crypto.createHash('sha256').update(image).digest('hex')};
 const meta={ContentType:'image/webp',ContentLength:image.length,ETag:'"test"'};
 const s=storage({head:meta,lastHead:meta,get:meta,bytes:image});
 const result=await readVerifiedStoryRange({story:media,r2:s.r2});assert.deepEqual(result.bytes,image);assert.equal(result.plan.partial,false);
});
