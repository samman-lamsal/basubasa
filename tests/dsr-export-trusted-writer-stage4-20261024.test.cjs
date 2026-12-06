'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {stageApprovedDsrExport, WORKER_LOGIN} = require('../backend/services/dsrExportTrustedWriter');
const {openExport} = require('../backend/services/dsrExportEnvelope');
const id = '11111111-1111-4111-8111-111111111111';
const rid = '22222222-2222-4222-8222-222222222222';
const key = 'a0'.repeat(32);
const plaintext = Buffer.from(JSON.stringify({schema:'basubasa-dsr-export-v1', accountId:id,
  requestId:rid, data:{profile:null}}));
const approve = async({requestId,accountId}) => ({ready:true,requestId,accountId,
  schema:'basubasa-dsr-export-v1'});
function run(opts={}) {
  const queries = [], releases=[];
  const client = {
    query:async(sql,params)=>{
      queries.push({sql,params});
      if (opts.fail && sql.includes(opts.fail)) throw new Error('synthetic query failure');
      if (sql.includes('session_user AS login_role')) return {rowCount:1,
        rows:[{current_role:opts.currentRole||WORKER_LOGIN,
          login_role:opts.loginRole||WORKER_LOGIN}]};
      if (sql.includes('basubasa_dsr_export_stage_artifact')) return {
        rowCount:1,rows:[{written:opts.written||rid}]};
      return {rowCount:0,rows:[]};
    },
    release:err=>releases.push(err),
  };
  const args={pool:{connect:async()=>client},requestId:rid,accountId:id,plaintext,
    verifyComplete:approve,key,...opts.args};
  return {queries,releases,run:()=>stageApprovedDsrExport(args)};
}
test('complete certified encrypted payload stages once under worker authority',async()=>{
  const h=run(); assert.deepEqual(await h.run(),{staged:true,requestId:rid,accountId:id});
  const cmd=h.queries.find(x=>x.sql.includes('basubasa_dsr_export_stage_artifact'));
  assert.deepEqual(cmd.params.slice(0,2),[rid,id]);
  assert.deepEqual(openExport({requestId:rid,accountId:id,artifact:{encrypted_payload:cmd.params[2],
    nonce:cmd.params[3],auth_tag:cmd.params[4],plaintext_bytes:cmd.params[5],
    plaintext_sha256:cmd.params[6]},key}),plaintext);
  assert.equal(h.queries.filter(x=>x.sql==='COMMIT').length,1);
  assert.deepEqual(h.releases,[undefined]);
});
test('cannot stage without an explicit trusted completeness verifier',async()=>{
  const h=run({args:{verifyComplete:undefined}});
  await assert.rejects(h.run(),/Trusted full-snapshot verification unavailable/);
  assert.equal(h.queries.length,0);
});
for(const invalid of [null,{},false,{ready:true},{ready:true,requestId:rid,accountId:id,
  schema:'wrong'},{ready:true,requestId:id,accountId:id,schema:'basubasa-dsr-export-v1'}]) {
  test('rejects unverified or mismatched completeness proof',async()=>{
    const h=run({args:{verifyComplete:async()=>invalid}});
    await assert.rejects(h.run(),/Trusted full-snapshot verification failed/);
    assert.equal(h.queries.length,0);
  });
}
test('verifier failure is sanitized and does not connect',async()=>{
  const h=run({args:{verifyComplete:async()=>{throw Error('secret PII')}}});
  await assert.rejects(h.run(),e=>!e.message.includes('secret PII'));
  assert.equal(h.queries.length,0);
});
for(const v of [Buffer.alloc(0),Buffer.alloc(4*1024*1024+1),'untrusted string']) {
  test('invalid plaintext size or type stops before database connection',async()=>{
    const h=run({args:{plaintext:v}});await assert.rejects(h.run());
    assert.equal(h.queries.length,0);
  });
}
for(const {currentRole,loginRole} of [{currentRole:'socialapp'},{loginRole:'socialapp'}]){
  test('rejects web login and SET ROLE impersonation',async()=>{
    const h=run({currentRole,loginRole});
    await assert.rejects(h.run(),/Dedicated export writer authority required/);
    assert.equal(h.queries.some(x=>x.sql.includes('basubasa_dsr_export_stage_artifact')),false);
    assert.equal(h.queries.filter(x=>x.sql==='ROLLBACK').length,1);
    assert.ok(h.releases[0] instanceof Error);
  });
}
test('database staging failure rolls back and poisons client',async()=>{
  const h=run({fail:'basubasa_dsr_export_stage_artifact'});
  await assert.rejects(h.run(),/synthetic query failure/);
  assert.equal(h.queries.filter(x=>x.sql==='ROLLBACK').length,1);
  assert.equal(h.queries.filter(x=>x.sql==='COMMIT').length,0);
  assert.ok(h.releases[0] instanceof Error);
});
test('unexpected staging result cannot commit',async()=>{
  const h=run({written:id});await assert.rejects(h.run(),/Artifact staging result invalid/);
  assert.equal(h.queries.filter(x=>x.sql==='COMMIT').length,0);
});
test('lost COMMIT acknowledgment is not rolled back or retried and client is discarded',async()=>{
  const h=run({fail:'COMMIT'});await assert.rejects(h.run(),/synthetic query failure/);
  assert.equal(h.queries.filter(x=>x.sql==='COMMIT').length,1);
  assert.equal(h.queries.filter(x=>x.sql==='ROLLBACK').length,0);
  assert.equal(h.queries.filter(x=>x.sql.includes('basubasa_dsr_export_stage_artifact')).length,1);
  assert.ok(h.releases[0] instanceof Error);
});
test('failed BEGIN does not attempt ROLLBACK',async()=>{
  const h=run({fail:'BEGIN'});await assert.rejects(h.run());
  assert.equal(h.queries.filter(x=>x.sql==='ROLLBACK').length,0);
});
test('SQL migration restricts writer and never gives direct table DML',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../backend/migrations/20261024_dsr_export_trusted_writer.sql'),'utf8');
  assert.match(sql,/SECURITY DEFINER/);
  assert.match(sql,/session_user <> 'basubasa_dsr_export_writer'/);
  assert.match(sql,/r\.status <> 'processing'/);
  assert.match(sql,/r\.account_id <> p_account_id/);
  assert.match(sql,/SET search_path = pg_catalog, pg_temp/);
  assert.match(sql,/REVOKE ALL ON FUNCTION/);
  assert.match(sql,/REVOKE ALL ON TABLE/);
  assert.doesNotMatch(sql,/GRANT (SELECT|INSERT|UPDATE|DELETE|ALL) ON .*basubasa_dsr_export_artifacts TO basubasa_dsr_export_writer/);
  assert.match(sql,/GRANT EXECUTE ON FUNCTION/);
  assert.match(sql,/v_now\+INTERVAL '7 days'/);
  assert.match(sql,/INSERT INTO public.basubasa_dsr_export_artifacts/);
  assert.doesNotMatch(sql,/ON CONFLICT DO UPDATE/i);
});
