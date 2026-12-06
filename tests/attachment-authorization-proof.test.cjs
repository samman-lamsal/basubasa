'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const {signAttachment}=require('../backend/services/attachmentAuthorizationProof');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const input={operation:'post_image',actorId:id(1),sessionId:id(2),authVersion:0,requestId:id(3),payloadSha256:'a'.repeat(64)};
const key='b'.repeat(64),now=1800000000000;
for(const operation of ['post_image','avatar','reel','story'])test(`${operation}: real HMAC binds exact scope and session`,()=>{
 const p=signAttachment({...input,operation},key,now);
 assert.deepEqual(JSON.parse(p.body),['basubasa-attachment-v1',operation,id(1),id(2),0,id(3),'a'.repeat(64),now/1000+30]);
 assert.equal(p.signature,crypto.createHmac('sha256',Buffer.from(key,'hex')).update(p.body).digest('hex'));
 assert.equal(Object.isFrozen(p),true);
});
test('changing any claim changes signature',()=>{
 const original=signAttachment(input,key,now);
 for(const patch of [{actorId:id(4)},{sessionId:id(4)},{requestId:id(4)},{authVersion:1},{operation:'reel'},{payloadSha256:'c'.repeat(64)}])
 assert.notEqual(signAttachment({...input,...patch},key,now).signature,original.signature);
});
test('invalid or sessionless contexts fail before signing',()=>{
 for(const patch of [{sessionId:null},{sessionId:id(2)+'\n'},{actorId:'bad'},{requestId:undefined},{authVersion:-1},{authVersion:0.5},{authVersion:2147483648},{operation:'public'},{payloadSha256:'invalid'}])
 assert.throws(()=>signAttachment({...input,...patch},key,now),TypeError);
 assert.throws(()=>signAttachment(input,'invalid',now),TypeError);
});

test('proof signer rejects trailing line terminators in payload hashes and keys',()=>{
 for(const suffix of ['\n','\r','\r\n','\u2028','\u2029']) {
  assert.throws(()=>signAttachment({...input,payloadSha256:input.payloadSha256+suffix},key,now),TypeError);
  assert.throws(()=>signAttachment(input,key+suffix,now),TypeError);
 }
});
test('SQL preserves exact lock order, private execution and narrow error handling',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../review_proposals/attachment_session_authorization_CLONE_ONLY.sql'),'utf8');
 assert.ok(sql.indexOf('pg_advisory_xact_lock')<sql.indexOf('FROM public.accounts WHERE id=actor FOR UPDATE'));
 assert.ok(sql.indexOf('FROM public.accounts WHERE id=actor FOR UPDATE')<sql.indexOf('FROM public.sessions'));
 assert.match(sql,/'basubasa:auth-account:v1:'\|\|actor::text,715005/);
 assert.match(sql,/REVOKE ALL ON FUNCTION .* FROM PUBLIC/);
 assert.doesNotMatch(sql,/WHEN OTHERS|GRANT EXECUTE/);
 assert.match(sql,/ON CONFLICT\(actor_id,request_id\) DO NOTHING/);
});
test('clone harness embeds unchanged authorization SQL and pins acceptance bytes',()=>{
 const root=path.join(__dirname,'..');
 const sql=fs.readFileSync(path.join(root,'review_proposals/attachment_session_authorization_CLONE_ONLY.sql'),'utf8');
 const suite=fs.readFileSync(path.join(root,'review_proposals/attachment_session_authorization_acceptance_CLONE_ONLY.sql'));
 const runner=fs.readFileSync(path.join(root,'tools/run_attachment_session_auth_clone_REVIEW_ONLY.py'),'utf8');
 assert.ok(suite.toString().includes(sql));assert.ok(runner.includes(crypto.createHash('sha256').update(suite).digest('hex')));
 const checks=[...suite.toString().matchAll(/SELECT 'PASS:([a-z_]+)'/g)].map(m=>m[1]);assert.equal(checks.length,11);
 for(const c of checks)assert.ok(runner.includes(`'${c}'`));
 assert.ok(runner.includes('--approved-fresh-clone-session-auth-test'));
 assert.match(suite.toString(),/ROLLBACK;[\s\S]*fixture_rollback/);
});
