'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const writer=require('../backend/services/storyLifecycleWriter');
const user={id:crypto.randomUUID(),sessionId:crypto.randomUUID(),authVersion:0,accountType:'normal'},key='ab'.repeat(32);
test('source gate stays closed irrespective of environment',()=>{
 process.env.BASUBASA_STORY_LIFECYCLE_ENABLED='1';assert.equal(writer.isEnabled(),false);
});
test('proof binds operation, session, payload hash, nonce and deadline',()=>{
 const p=writer.sign(user,'story_create',crypto.randomUUID(),null,'caption',key),body=JSON.parse(p.body);
 assert.equal(body[2],user.id);assert.equal(body[3],user.sessionId);
 assert.equal(body[6],crypto.createHash('sha256').update(p.payload).digest('hex'));
 assert.equal(p.mac,crypto.createHmac('sha256',Buffer.from(key,'hex')).update(p.body).digest('hex'));
 assert.ok(body[7]>Date.now()/1000&&body[7]<=Date.now()/1000+25);
 assert.notEqual(body[5],JSON.parse(writer.sign(user,'highlight_create',null,null,'title',key).body)[5]);
});
test('anonymous, missing session, invalid auth version, keys and scope fail closed',()=>{
 for(const u of [{...user,accountType:'anonymous'},{...user,sessionId:null},{...user,authVersion:-1}])assert.throws(()=>writer.sign(u,'story_delete',crypto.randomUUID(),null,null,key));
 for(const k of ['',null,'ab','AB'.repeat(32)])assert.throws(()=>writer.sign(user,'highlight_create',null,null,'title',k));
 assert.throws(()=>writer.sign(user,'grant_admin',null,null,null,key));
 assert.throws(()=>writer.sign(user,'story_delete','not-a-uuid',null,null,key));
});
test('lost acknowledgement returns reconciliation without retrying',async()=>{
 process.env.BASUBASA_STORY_LIFECYCLE_KEY_HEX=key;let calls=0,status,body;
 const pool={query:async()=>{calls++;throw Error('lost commit acknowledgement');}};
 const res={status(n){status=n;return this;},json(v){body=v;return this;}};
 await writer.respond(pool,{user},res,'highlight_create',null,null,'title');
 assert.equal(calls,1);assert.equal(status,503);assert.equal(body.reconciliationRequired,true);
});
test('malformed database success never becomes HTTP success',async()=>{
 process.env.BASUBASA_STORY_LIFECYCLE_KEY_HEX=key;
 for(const value of [{rowCount:0,rows:[]},{rowCount:1,rows:[{result:{status:201,body:{}}}]}]){
  await assert.rejects(writer.execute({query:async()=>value},user,'highlight_create',null,null,'title'));
 }
});
