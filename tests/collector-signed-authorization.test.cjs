'use strict';
// Ephemeral signing keys and synthetic workspace fixtures only. No collector,
// real approval, database, credential file, network or service execution.
const test=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const {Worker}=require('node:worker_threads');
const api=require('../tools/collector-signed-authorization.cjs');
const ROOT=path.resolve(__dirname,'..');
const MODULE=path.join(ROOT,'tools/collector-signed-authorization.cjs');
const keys=crypto.generateKeyPairSync('ed25519');
const publicKeyDer=keys.publicKey.export({format:'der',type:'spki'});
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const canonical=o=>Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(o).sort().map(k=>[k,o[k]]))));
function fixture(t){
 const directory=fs.mkdtempSync(path.join(ROOT,'evidence','collector-signed-fixture-'));
 t.after(()=>{assert(path.relative(ROOT,directory).startsWith('evidence'+path.sep));fs.rmSync(directory,{recursive:true,force:true});});
 const replay=path.join(directory,'replay');fs.mkdirSync(replay);
 const files={},expected={};
 for(const field of api.HASH_FIELDS)expected[field]=hash(Buffer.from(field));
 for(const field of api.SOURCE_FIELDS){const p=path.join(directory,field+'.fixture');const b=Buffer.from('synthetic '+field);fs.writeFileSync(p,b);files[field]=p;expected[field]=hash(b);}
 Object.assign(expected,{runner_identity:'synthetic-runner',system_identifier:'123456789',database:'synthetic_catalog',port:'58447',source_root:directory,output_file:path.join(directory,'outcome.json'),replay_directory:replay});
 const now=Date.now();
 const payload={...expected,format:api.FORMAT,scope:api.SCOPE,decision:api.DECISION,
  run_id:crypto.randomBytes(16).toString('hex'),issued_at:new Date(now-1000).toISOString(),
  not_before:new Date(now-1000).toISOString(),expires_at:new Date(now+600000).toISOString()};
 function signed(value=payload,signingKey=keys.privateKey){const bytes=canonical(value);return {payload:bytes,signature:crypto.sign(null,bytes,signingKey),publicKeyDer,pinnedKeySha256:hash(publicKeyDer),expected,now};}
 return {directory,replay,files,expected,payload,now,signed,proof:()=>api.verifyApproval(signed())};
}

test('genuine Ed25519 signature verifies exact bindings but never authorizes execution',t=>{
 const f=fixture(t),proof=f.proof();assert.equal(proof.runId,f.payload.run_id);
 assert.equal(proof.authorizationSha256,hash(f.signed().payload));assert.equal(proof.readyForExecution,false);
 assert(Object.isFrozen(proof));
});
test('unsigned, damaged signature and changed signed bytes are refused',t=>{
 const f=fixture(t),signed=f.signed();
 assert.throws(()=>api.verifyApproval({...signed,signature:Buffer.alloc(0)}),{code:'TRUST_INPUT_INVALID'});
 const signature=Buffer.from(signed.signature);signature[0]^=1;
 assert.throws(()=>api.verifyApproval({...signed,signature}),{code:'APPROVAL_SIGNATURE_INVALID'});
 const payload=Buffer.from(signed.payload);payload[payload.indexOf('synthetic-runner')]=0x78;
 assert.throws(()=>api.verifyApproval({...signed,payload}),{code:'APPROVAL_SIGNATURE_INVALID'});
});
test('foreign signing key and attacker-selected trust anchor are refused',t=>{
 const f=fixture(t),foreign=crypto.generateKeyPairSync('ed25519');
 assert.throws(()=>api.verifyApproval(f.signed(f.payload,foreign.privateKey)),{code:'APPROVAL_SIGNATURE_INVALID'});
 const changed={...f.signed(),publicKeyDer:foreign.publicKey.export({format:'der',type:'spki'})};
 assert.throws(()=>api.verifyApproval(changed),{code:'TRUST_INPUT_INVALID'});
});
test('non-Ed25519 key is refused even with matching external fingerprint',t=>{
 const f=fixture(t),foreign=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
 const der=foreign.publicKey.export({format:'der',type:'spki'});
 assert.throws(()=>api.verifyApproval({...f.signed(),publicKeyDer:der,pinnedKeySha256:hash(der)}),{code:'APPROVAL_SIGNATURE_INVALID'});
});
test('signed duplicate fields, unknown fields and noncanonical bytes are refused',t=>{
 const f=fixture(t);
 const cases=[Buffer.from(JSON.stringify(f.payload)),Buffer.from(canonical(f.payload).toString().replace('{','{"scope":"other",')),canonical({...f.payload,publicKey:'attacker'}),Buffer.from('[]')];
 for(const payload of cases)assert.throws(()=>api.verifyApproval({...f.signed(),payload,signature:crypto.sign(null,payload,keys.privateKey)}),{code:'APPROVAL_SHAPE_INVALID'});
});
test('every source, target, identity, approval-report and ACL binding is enforced',t=>{
 const f=fixture(t);
 for(const field of api.BINDING_FIELDS){const value={...f.payload,[field]:'substituted'};
  assert.throws(()=>api.verifyApproval(f.signed(value)),{code:'APPROVAL_BINDING_INVALID'},field);}
});
test('scope, decision and run identifier cannot broaden authorization',t=>{
 const f=fixture(t);
 for(const change of [{scope:'migrate'},{decision:'approved-for-production'},{run_id:'../escape'},{format:'legacy'}])
  assert.throws(()=>api.verifyApproval(f.signed({...f.payload,...change})),{code:'APPROVAL_BINDING_INVALID'});
});
test('expired, future, overlong and invalid UTC validity windows are refused',t=>{
 const f=fixture(t);
 const changes=[{expires_at:new Date(f.now).toISOString()},
  {not_before:new Date(f.now+1000).toISOString()},
  {issued_at:new Date(f.now+1000).toISOString()},
  {expires_at:new Date(f.now+3600001).toISOString()},
  {issued_at:'2026-02-30T00:00:00.000Z'},
  {expires_at:'2026-10-23T00:00:00+00:00'}];
 for(const change of changes)assert.throws(()=>api.verifyApproval(f.signed({...f.payload,...change})),{code:'APPROVAL_TIME_INVALID'});
});
test('oversized approval and absent external bindings fail closed',t=>{
 const f=fixture(t);
 assert.throws(()=>api.verifyApproval({...f.signed(),payload:Buffer.alloc(16385)}),{code:'TRUST_INPUT_INVALID'});
 assert.throws(()=>api.verifyApproval({...f.signed(),expected:{}}),{code:'TRUST_INPUT_INVALID'});
});
test('forged proof objects cannot capture source or reserve a run',t=>{
 const f=fixture(t);
 assert.throws(()=>api.captureSources({runId:f.payload.run_id},{workspaceRoot:f.directory,files:f.files}),{code:'VERIFIED_APPROVAL_REQUIRED'});
 assert.throws(()=>api.reserveReplay({runId:f.payload.run_id},{workspaceRoot:f.directory}),{code:'VERIFIED_APPROVAL_REQUIRED'});
});
test('captured verified bytes survive replacement and cannot be mutated by readers',t=>{
 const f=fixture(t),snapshots=api.captureSources(f.proof(),{workspaceRoot:f.directory,files:f.files});
 const before=snapshots.read('collector_sha256');
 fs.writeFileSync(f.files.collector_sha256,'changed after capture');
 snapshots.read('collector_sha256').fill(0);
 assert.deepEqual(snapshots.read('collector_sha256'),before);assert.equal(snapshots.readyForExecution,false);
});
test('source mismatch and incomplete source bindings refuse capture',t=>{
 const f=fixture(t);fs.writeFileSync(f.files.sql_sha256,'altered SQL');
 assert.throws(()=>api.captureSources(f.proof(),{workspaceRoot:f.directory,files:f.files}),{code:'SOURCE_HASH_MISMATCH'});
 assert.throws(()=>api.captureSources(f.proof(),{workspaceRoot:f.directory,files:{}}),{code:'SOURCE_BINDING_INVALID'});
});
test('source path escape is refused before reading outside workspace',t=>{
 const f=fixture(t),files={...f.files,sql_sha256:path.join(f.directory,'..','not-permitted.sql')};
 assert.throws(()=>api.captureSources(f.proof(),{workspaceRoot:f.directory,files}),{code:'PATH_BOUNDARY_INVALID'});
});
test('hardlinked sources are refused',t=>{
 const f=fixture(t);fs.linkSync(f.files.sql_sha256,path.join(f.directory,'hardlink'));
 assert.throws(()=>api.captureSources(f.proof(),{workspaceRoot:f.directory,files:f.files}),{code:'SOURCE_FILE_INVALID'});
});
test('replay reservation is exclusive and cannot become execution approval',t=>{
 const f=fixture(t),proof=f.proof();
 const receipt=api.reserveReplay(proof,{workspaceRoot:f.directory});
 assert.equal(receipt.readyForExecution,false);assert.equal(receipt.runId,proof.runId);
 const marker=JSON.parse(fs.readFileSync(path.join(f.replay,proof.runId+'.consumed'),'utf8'));
 assert.equal(marker.authorization_sha256,proof.authorizationSha256);
 assert.throws(()=>api.reserveReplay(f.proof(),{workspaceRoot:f.directory}),{code:'APPROVAL_ALREADY_CONSUMED'});
});
test('expired verified capability cannot be reserved or capture files',t=>{
 const f=fixture(t),proof=f.proof(),now=Date.parse(f.payload.expires_at);
 assert.throws(()=>api.reserveReplay(proof,{workspaceRoot:f.directory,now}),{code:'APPROVAL_TIME_INVALID'});
 assert.throws(()=>api.captureSources(proof,{workspaceRoot:f.directory,files:f.files,now}),{code:'APPROVAL_TIME_INVALID'});
});
test('failed marker fsync consumes the run without permitting execution or retry',t=>{
 const f=fixture(t),proof=f.proof();
 const mocked=t.mock.method(fs,'fsyncSync',()=>{throw Error('synthetic private filesystem diagnostic');});
 assert.throws(()=>api.reserveReplay(proof,{workspaceRoot:f.directory}),{code:'REPLAY_RESERVATION_FAILED'});
 mocked.mock.restore();
 assert.throws(()=>api.reserveReplay(f.proof(),{workspaceRoot:f.directory}),{code:'APPROVAL_ALREADY_CONSUMED'});
});
test('directory durability failure is explicit and never grants execution approval',t=>{
 const f=fixture(t),real=fs.fsyncSync;let calls=0;
 t.mock.method(fs,'fsyncSync',fd=>{calls++;if(calls===2)throw Error('synthetic directory flush failure');return real(fd);});
 const receipt=api.reserveReplay(f.proof(),{workspaceRoot:f.directory});
 assert.equal(receipt.directorySynced,false);assert.equal(receipt.readyForExecution,false);
 assert.equal(receipt.status,'RESERVED_PENDING_DIRECTORY_DURABILITY');
});
test('filesystem diagnostics never expose raw paths or OS messages',t=>{
 const f=fixture(t);fs.unlinkSync(f.files.sql_sha256);
 assert.throws(()=>api.captureSources(f.proof(),{workspaceRoot:f.directory,files:f.files}),error=>
  error.code==='AUTHORIZATION_IO_UNAVAILABLE'&&error.message==='Collector authorization unavailable');
});
test('concurrent independently verified worker reservations have one winner',async t=>{
 const f=fixture(t),signed=f.signed();
 const code=`const {parentPort,workerData}=require('node:worker_threads');const a=require(workerData.module);
 const s=workerData.signed;s.payload=Buffer.from(s.payload);s.signature=Buffer.from(s.signature);s.publicKeyDer=Buffer.from(s.publicKeyDer);
 try{const result=a.reserveReplay(a.verifyApproval(s),{workspaceRoot:workerData.root,now:s.now});parentPort.postMessage({ok:true,ready:result.readyForExecution});}
 catch(e){parentPort.postMessage({ok:false,code:e.code});}`;
 const results=await Promise.all(Array.from({length:6},()=>new Promise((resolve,reject)=>{
  const worker=new Worker(code,{eval:true,workerData:{module:MODULE,signed,root:f.directory}});
  worker.once('message',resolve);worker.once('error',reject);
 })));
 assert.equal(results.filter(r=>r.ok).length,1);assert.equal(results.filter(r=>r.code==='APPROVAL_ALREADY_CONSUMED').length,5);
 assert.equal(results.find(r=>r.ok).ready,false);
});
