"use strict";
const {test} = require("node:test");
const assert=require("node:assert/strict");
const {Readable}=require("node:stream");
const fs=require("node:fs");
const path=require("node:path");
const probe=require("../review_proposals/r2LiveSentinelReadback_REVIEW_ONLY.cjs");
const commands={
 HeadObjectCommand:class HeadObjectCommand {constructor(input){this.input=input}},
 GetObjectCommand:class GetObjectCommand {constructor(input){this.input=input}}
};
const body=fs.readFileSync(probe.LOCAL_FIXTURE);
const etag='"readback-probe-etag"';
const meta=()=>({ContentLength:body.length,ETag:etag,ContentType:'text/plain'});
function mock({headMutate,getMutate,bodyMutate,afterMutate,throwsOn}={}){
 const sent=[];
 const client={async send(cmd){
  sent.push(cmd);
  if (throwsOn && sent.length===throwsOn)throw Error('simulated network failure');
  if (cmd instanceof commands.HeadObjectCommand) {
    return {...meta(),...(sent.length===1?headMutate:afterMutate)};
  }
  if(cmd instanceof commands.GetObjectCommand){
    return {...meta(),...getMutate,Body:Readable.from([bodyMutate??body])};
  }
  throw Error('write or unsupported command attempted');
 }};
 return {client,sent};
}
const args=e=>({client:e.client,commands,bucket:probe.BUCKET,
 key:probe.OBJECT_KEY,authorization:probe.APPROVAL});
test('sentinel on-disk bytes and SHA are pinned',async()=>{
 const info=await probe.verifyLocalFixture();
 assert.equal(info.size,body.length);
 assert.equal(info.sha256,probe.EXPECTED_SHA256);
 assert.ok(body.length<1024*1024);
});
test('correct bounded HEAD conditional GET HEAD yields observation only',async()=>{
 const e=mock();const result=await probe.runAuthorizedSentinelProbe(args(e));
 assert.deepEqual(e.sent.map(x=>x.constructor.name),
   ['HeadObjectCommand','GetObjectCommand','HeadObjectCommand']);
 assert.equal(e.sent[1].input.IfMatch,etag);
 assert.equal(e.sent[1].input.Key,probe.OBJECT_KEY);
 assert.equal(e.sent[1].input.Bucket,probe.BUCKET);
 assert.equal(result.observedSha256,probe.EXPECTED_SHA256);
 assert.equal(result.versionPinned,false);
 assert.equal(result.deletionAuthorized,false);
 assert.equal(result.publicationAuthorized,false);
});
test('missing authorization refuses before touching R2',async()=>{
 const e=mock();await assert.rejects(probe.runAuthorizedSentinelProbe({...args(e),authorization:undefined}));
 assert.equal(e.sent.length,0);
});
test('wrong bucket and non-sentinel key refuse before network',async()=>{
 const e=mock();for(const change of [{bucket:'basubasa-reels'},{key:'posts/images/userpic.jpg'}]){
  await assert.rejects(probe.runAuthorizedSentinelProbe({...args(e),...change}));
 } assert.equal(e.sent.length,0);
});
test('HEAD byte mismatch prevents conditional GET',async()=>{
 const e=mock({headMutate:{ContentLength:body.length+1}});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,1);
});
test('HEAD invalid ETag prevents conditional GET',async()=>{
 const e=mock({headMutate:{ETag:''}});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,1);
});
test('wrong GET body hash refuses result',async()=>{
 const e=mock({bodyMutate:Buffer.alloc(body.length)});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,2);
});
test('shorter GET refuses result',async()=>{
 const e=mock({bodyMutate:body.subarray(0,-1)});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,2);
});
test('oversize GET refuses without uncontrolled memory read',async()=>{
 const e=mock({bodyMutate:Buffer.concat([body,Buffer.from('extra')])});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,2);
});
test('conditional GET altered ETag fails',async()=>{
 const e=mock({getMutate:{ETag:'"another"'}});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,2);
});
test('GET returning range fails',async()=>{
 const e=mock({getMutate:{ContentRange:'bytes 0-1/2'}});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,2);
});
test('final HEAD changed fails',async()=>{
 const e=mock({afterMutate:{ETag:'"replaced"'}});
 await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,3);
});
test('network errors do not produce a readback receipt',async()=>{
 const e=mock({throwsOn:2});await assert.rejects(probe.runAuthorizedSentinelProbe(args(e)));
 assert.equal(e.sent.length,2);
});
test('CLI opt-in and no storage mutations/deletion/document writes in new code',()=>{
 const root=path.join(__dirname,'..');
 const src=fs.readFileSync(path.join(root,'run_r2_live_readonly_REVIEW_ONLY.cjs'),'utf8');
 const module=fs.readFileSync(path.join(root,'review_proposals/r2LiveSentinelReadback_REVIEW_ONLY.cjs'),'utf8');
 const active=fs.readFileSync(path.join(root,'backend/services/r2Storage.js'),'utf8');
 assert.ok(src.includes('"--live-readonly"'));
 assert.ok(src.includes('BASUBASA_R2_PROBE_AUTHORIZE'));
 const executable=(src+'\n'+module).split('\n').filter(line=>!line.trimStart().startsWith('//')).join('\n');
 assert.doesNotMatch(executable,/\b(?:PutObjectCommand|DeleteObjectCommand|ListObjectsV2Command)\b|\.env\.r2|process\.env\.AWS_SECRET/i);
 assert.ok(active.includes('MEDIA_LEASE_PROTOCOL_UNACCEPTED'));
});
