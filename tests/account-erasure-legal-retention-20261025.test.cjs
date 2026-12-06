"use strict";
// Exact SQL boundary test and offline transaction mock: no database, file
// deletion, provider calls, credentials, or production access.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../backend/services/accountDeletionSafe.js'),'utf8');
const COPYRIGHT_SQL=(source.match(/\["COPYRIGHT_CASE_RETENTION", `([\s\S]*?)`/)||[])[1];
const ACCOUNT='00000001-0000-4000-8000-000000000001';
const MEDIA='00000002-0000-4000-8000-000000000002';

function fixture({blocked=false,sqlFailure=null,badRollback=false}={}){
 const calls=[],releases=[],client={
  async query(sql,args){
   calls.push({sql,args});
   if(sql.includes('AS installed'))return {rowCount:1,rows:[{installed:false}]}; /* round 6: HIDE migration absent here */
   if(sql==='ROLLBACK'&&badRollback)throw new Error('rollback-failed');
   if(sql==='BEGIN'||sql==='ROLLBACK'||sql.startsWith('SET LOCAL'))return {rowCount:0,rows:[]};
   if(sql.includes('SELECT id FROM accounts WHERE id=$1'))return {rowCount:1,rows:[{id:ACCOUNT}]};
   if(sql.includes('FROM media_assets WHERE owner_account_id=$1'))return {rowCount:1,rows:[{id:MEDIA}]};
   if(/^SELECT id FROM public\.(posts|reels|comments|reel_comments|stories|story_highlights|anonymous_aliases) WHERE account_id=\$1 /.test(sql))return {rowCount:0,rows:[]};
   if(sql.includes('FROM moderation_actions')||sql.includes('FROM reports x'))return {rowCount:1,rows:[{blocked:false}]};
   if(sql.includes('FROM public.basubasa_copyright_cases')){
    if(sqlFailure){const e=new Error('legal-read-failed'); e.code=sqlFailure;throw e;}
    return {rowCount:1,rows:[{blocked}]};
   }
   throw new Error('UnexpectedSQL');
  },
  release:e=>releases.push(e)
 };
 const m={exports:{}};
 vm.runInNewContext(source,{module:m,require:name=>{
  if(name==='./mediaCleanupStorage')return {validateCleanupTarget:()=>{throw new Error('unexpected cleanup target')}};
  if(name==='./identitySchemaReadiness')return {IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false};
  if(name==='./commentV2AccountScopedGate')return async()=>{throw Error('UNEXPECTED_OPEN_GATE_LOCK')};
  throw new Error('Unexpected module '+name);
 },console,Buffer},{filename:'accountDeletionSafe.js'});
 return {run:()=>m.exports.deleteOne({connect:async()=>client},ACCOUNT),calls,releases};
}

test('copyright guard covers owner, claimant, and both retained media references',()=>{
 for(const term of ['c.owner_account_id=$1','c.claimant_account_id=$1',
 'c.media_id=ANY($2::uuid[])','c.secondary_media_id=ANY($2::uuid[])'])assert(COPYRIGHT_SQL.includes(term),term);
});
test('copyright appellants keep legal-case identity until disclosure review',()=>{
 assert.match(COPYRIGHT_SQL,/FROM public\.basubasa_copyright_appeals a\s+WHERE a\.appellant_account_id=\$1/);
});
test('copyright strikes must not vanish through ON DELETE CASCADE',()=>{
 assert.match(COPYRIGHT_SQL,/FROM public\.basubasa_copyright_strikes s\s+WHERE s\.account_id=\$1/);
});
test('legal records checked with locked account and media before any mutation',async()=>{
 const f=fixture({blocked:true});
 assert.equal(await f.run(),'DEFERRED_COPYRIGHT_CASE_RETENTION');
 const legalIndex=f.calls.findIndex(x=>x.sql.includes('FROM public.basubasa_copyright_cases'));
 assert(legalIndex>1);
 assert(f.calls.slice(0,legalIndex).some(x=>x.sql.includes('FROM media_assets')&&x.sql.includes('FOR UPDATE')));
 assert.deepEqual(Array.from(f.calls[legalIndex].args),[ACCOUNT,[MEDIA]]);
 assert(f.calls.every(x=>!/^\s*(DELETE|INSERT|UPDATE)\b/.test(x.sql)));
 assert.equal(f.calls.at(-1).sql,'ROLLBACK');
 assert.equal(f.releases.length,1);assert.equal(f.releases[0],undefined);
});
test('legal table unavailable fails closed and rolls back, never schedules deletion',async()=>{
 const f=fixture({sqlFailure:'42P01'});
 await assert.rejects(f.run(),e=>e.code==='42P01');
 assert.equal(f.calls.at(-1).sql,'ROLLBACK');
 assert(f.calls.every(x=>!/^\s*(DELETE|INSERT|UPDATE)\b/.test(x.sql)));
 assert.equal(f.releases[0],undefined);
});
test('failed rollback after failed legal check preserves SQL failure and discards pool client',async()=>{
 const f=fixture({sqlFailure:'42501',badRollback:true});
 await assert.rejects(f.run(),e=>e.code==='42501');
 assert.equal(f.releases.length,1);assert.match(f.releases[0].message,/rollback-failed/);
});
test('schema reference declares claimant, appeal appellant and strike owner retention hazards',()=>{
 const dir=path.join(__dirname,'../backend/migrations');
 const caseSql=fs.readFileSync(path.join(dir,'20261014_copyright_notice_review_foundation.sql'),'utf8');
 const lawSql=fs.readFileSync(path.join(dir,'20261023_international_legal_foundation.sql'),'utf8');
 assert.match(caseSql,/claimant_account_id uuid REFERENCES public\.accounts\(id\) ON DELETE SET NULL/);
 assert.match(caseSql,/appellant_account_id uuid REFERENCES public\.accounts\(id\) ON DELETE SET NULL/);
 assert.match(lawSql,/account_id uuid NOT NULL REFERENCES public\.accounts\(id\) ON DELETE CASCADE/);
 assert.match(lawSql,/CREATE TABLE IF NOT EXISTS public\.basubasa_copyright_strikes/);
});
