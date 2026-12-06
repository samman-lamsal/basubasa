'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {prepareAuthenticatedMultipartPreview:prepare}=require('../backend/services/dsrMultipartAtomicStagingCandidate');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA}=require('../backend/services/dsrScopedPagedPreview');
const requestId='11111111-1111-4111-8111-111111111111';
const user={id:'22222222-2222-4222-8222-222222222222',sessionId:'33333333-3333-4333-8333-333333333333',authVersion:2};
const key='ab'.repeat(32);
function harness(fault){
  const calls=[],releases=[],tickets=[],plaintext=[];let manifest,parts=[],signed=0,readerNumber=0;
  const roles={authority:'basubasa_dsr_export_authority',reader:'basubasa_dsr_export_reader',writer:'basubasa_dsr_multipart_candidate_writer'};
  const row=(name,i)=>Object.fromEntries(CATEGORY_PLAN[name].columns.map(c=>[c,
    c==='account_id'?user.id:c==='id'?(name==='account'?user.id:`44444444-4444-4444-8444-${String(i).padStart(12,'0')}`):null]));
  const pool=role=>({connect:async()=>{
    const number=role==='reader'?++readerNumber:0;
    return {query:async(sql,args)=>{
      calls.push({role,number,sql,args});
      if(sql.includes('current_user'))return {rowCount:1,rows:[{current_role:roles[role],login_role:roles[role]}]};
      if(sql==='COMMIT'&&((fault==='collector_commit'&&role==='reader'&&number===1)||(fault==='writer_commit'&&role==='writer')))throw Error('uncertain '+role+' COMMIT');
      if(sql.includes('basubasa_dsr_issue_scoped_read_ticket')){tickets.push(args[2]);return {rowCount:1,rows:[{issued:true}]};}
      if(sql.includes('basubasa_read_capability_v2')){
        assert.equal(args[1],crypto.createHmac('sha256',Buffer.from('11'.repeat(32),'hex')).update(args[0]).digest('hex'));
        signed++;
        return {rowCount:1,rows:[{result:fault==='session'||(fault==='revoked_after_staging'&&signed===3)?{outcome:'invalid'}:
          {outcome:'ok',account:{auth_version:2,status:'active',email_verified_at:'synthetic'}}}]};
      }
      if(sql.includes('candidate_lock_session'))return {rowCount:1,rows:[{held:fault!=='lock'}]};
      if(sql.includes('basubasa_dsr_read_scoped_page')){
        const [rid,aid,,category,offset,size]=args;assert.equal(rid,requestId);assert.equal(aid,user.id);
        if(fault==='later_page'&&category==='posts')throw Error('synthetic later page failure');
        const all=category==='account'?[row(category,1)]:category==='posts'?Array.from({length:251},(_,i)=>row(category,i+1)):[];
        return {rowCount:1,rows:[{page:{requestId,accountId:user.id,category,offset,coverage:'scoped_core_only_not_full',rows:all.slice(offset,offset+size),hasMore:all.length>offset+size}}]};
      }
      if(sql.includes('candidate_begin(')){
        manifest={request_id:args[0],account_id:args[1],format_version:args[2],encrypted_manifest:args[3],manifest_nonce:args[4],manifest_auth_tag:args[5],part_count:args[6],preview_only:true,scope_complete:false,export_ready:false};
        return {rowCount:1,rows:[{accepted:requestId}]};
      }
      if(sql.includes('candidate_add_part(')){
        parts.push({part_index:args[2],part_category:args[3],encrypted_payload:args[4],part_nonce:args[5],part_auth_tag:args[6]});
        return {rowCount:1,rows:[{accepted:requestId}]};
      }
      if(sql.includes('candidate_finish('))return {rowCount:1,rows:[{accepted:requestId}]};
      if(sql.includes('candidate_read('))return {rowCount:parts.length,rows:parts.map((p,i)=>({...manifest,...p,...(fault==='tamper'&&i===1?{part_auth_tag:Buffer.alloc(16)}:{})}))};
      if(sql.includes('candidate_final_live('))return {rowCount:1,rows:[{live:true}]};
      return {rowCount:0,rows:[]};
    },release:error=>releases.push({role,number,error})};
  }});
  return {calls,releases,tickets,plaintext,get stored(){return !!manifest;},async run(override={}){
    const originalFrom=Buffer.from,prior=process.env.BASUBASA_READ_CAPABILITY_KEY_HEX;
    process.env.BASUBASA_READ_CAPABILITY_KEY_HEX='11'.repeat(32);
    Buffer.from=function(value,...args){const b=originalFrom.call(Buffer,value,...args);if(typeof value==='string'&&value.startsWith('{"schema":"'+SCHEMA))plaintext.push(b);return b;};
    try{return await prepare({authorityPool:pool('authority'),readerPool:pool('reader'),writerPool:pool('writer'),requestId,user,key,...override});}
    finally{Buffer.from=originalFrom;if(prior===undefined)delete process.env.BASUBASA_READ_CAPABILITY_KEY_HEX;else process.env.BASUBASA_READ_CAPABILITY_KEY_HEX=prior;}
  }};
}
test('actual services compose ticketed pagination, encryption, atomic storage and authenticated verification',async()=>{
  const h=harness(),r=await h.run();assert.equal(r.verified,true);assert.equal(r.downloadApproved,false);assert.equal(r.ready,false);
  assert.equal(r.categoryCounts.posts,251);assert.equal(r.categoryCounts.account,1);assert.equal(Object.keys(r.categoryCounts).length,24);
  assert.match(r.encryptedManifestSha256,/^[a-f0-9]{64}$/);assert.equal(r.encryptedPartSha256.length,2);
  assert(h.calls.some(c=>c.sql.includes('scoped_page')&&c.args[4]===250));
  assert.equal(h.tickets.length,2);assert.notStrictEqual(h.tickets[0],h.tickets[1]);
  for(const b of [...h.tickets,...h.plaintext])assert(b.equals(Buffer.alloc(b.length)));
  assert.equal(h.releases.length,5);assert(h.releases.every(r=>!r.error));
  assert(!JSON.stringify(r).includes('plaintext'));assert(!h.calls.some(c=>/DELETE|TRUNCATE/.test(c.sql)));
});
test('invalid or absent session never acquires a privileged client',async()=>{
  const h=harness();await assert.rejects(h.run({user:null}),/Invalid authenticated/);assert.equal(h.calls.length,0);
});
for(const fault of ['session','lock','later_page','collector_commit'])test('collection fails closed and clears secrets: '+fault,async()=>{
  const h=harness(fault);await assert.rejects(h.run());assert(!h.calls.some(c=>c.role==='writer'));
  assert.equal(h.tickets.length,1);for(const b of [...h.tickets,...h.plaintext])assert(b.equals(Buffer.alloc(b.length)));
  assert.equal(h.releases.length,2);
  if(fault==='collector_commit'){assert(!h.calls.some(c=>c.role==='reader'&&c.sql==='ROLLBACK'));assert(h.releases.at(-1).error);}
});
test('uncertain writer COMMIT stops without replay or retrieval ticket',async()=>{
  const h=harness('writer_commit');await assert.rejects(h.run(),/uncertain writer COMMIT/);
  assert.equal(h.tickets.length,1);assert.equal(h.calls.filter(c=>c.role==='writer'&&c.sql==='COMMIT').length,1);
  assert(!h.calls.some(c=>c.role==='writer'&&c.sql==='ROLLBACK'));for(const b of h.plaintext)assert(b.equals(Buffer.alloc(b.length)));
});
for(const fault of ['revoked_after_staging','tamper'])test('staged ciphertext cannot bypass final authenticated retrieval: '+fault,async()=>{
  const h=harness(fault);await assert.rejects(h.run());assert.equal(h.stored,true);assert.equal(h.tickets.length,2);
  assert.equal(h.releases.length,5);for(const b of [...h.tickets,...h.plaintext])assert(b.equals(Buffer.alloc(b.length)));
  assert(!h.calls.some(c=>/DELETE|TRUNCATE/.test(c.sql)));
});
