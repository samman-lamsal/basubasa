'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const guard=require('../backend/middleware/boundedFeedCursor');
const valid=Buffer.from(JSON.stringify({t:'2026-10-18T00:00:00Z',id:'b580a659-42bf-4ff9-8ac0-0c6144755cc8'})).toString('base64url');
function run(path,cursor,method='GET'){
 let next=0;const res={set(){return this;},status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
 guard({path,method,query:{cursor}},res,()=>next++);return {res,next};
}
for(const path of ['/api/posts','/api/posts/following','/api/reels','/api/notifications']){
 test(`${path}: normal and absent cursors preserve routing`,()=>{
  for(const value of [valid,'',undefined])assert.equal(run(path,value).next,1);
  assert.equal(run(path+'/',valid).next,1);
 });
 test(`${path}: malformed and oversized cursors cannot reach handlers`,()=>{
  for(const value of ['x'.repeat(513),['a','b'],{},'%%%',Buffer.from('{"t":"invalid","id":"invalid"}').toString('base64url')]){
   const result=run(path,value);assert.equal(result.next,0);assert.equal(result.res.code,400);
   assert.equal(result.res.body.error,'Invalid pagination cursor');
  }
 });
}
test('unrelated endpoint and mutation contracts are not changed',()=>{
 for(const path of ['/api/comments','/api/reels/some-id','/api/posts/some-id','/api/search'])assert.equal(run(path,'bad').next,1);
 assert.equal(run('/api/posts','bad','POST').next,1);
});
test('case-insensitive routing and implicit HEAD cannot bypass validation',()=>{
 assert.equal(run('/API/POSTS/FOLLOWING','x'.repeat(513)).res.code,400);
 assert.equal(run('/api/notifications','x'.repeat(513),'HEAD').res.code,400);
});

test('cursor accepts emitted microseconds but rejects rollover and ambiguous database timestamps',()=>{
 const encode=t=>Buffer.from(JSON.stringify({t,id:'b580a659-42bf-4ff9-8ac0-0c6144755cc8'})).toString('base64url');
 for(const t of ['2026-10-26T00:00:00.123456Z','2024-02-29T12:34:56Z'])assert.equal(run('/api/reels',encode(t)).next,1);
 for(const t of ['1','2026-02-30T00:00:00Z','2026-01-01T24:00:00Z','0000-01-01T00:00:00Z','2026-01-01','2026-01-01T00:00:00.1234567Z']){
  const r=run('/api/reels',encode(t));assert.equal(r.res.code,400);assert.equal(r.next,0);
 }
});
