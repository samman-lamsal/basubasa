'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {readCatalogBoundScopedDsr}=require('../backend/services/dsrCatalogBoundReader');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {CATALOG_SQL}=require('../backend/services/dsrSchemaCatalog');
function setup(failAt){
  const accountId='11111111-1111-4111-8111-111111111111',requestId='22222222-2222-4222-8222-222222222222';
  const catalog=[{name:'accounts',kind:'r',rls:false,force_rls:false,columns:[{name:'id',type:'uuid',nullable:false}],constraints:[]}];
  const bytes=Buffer.from(JSON.stringify(catalog)),queries=[],releases=[],error=new Error('synthetic transport failure');
  const datasets=Object.fromEntries(Object.keys(CATEGORY_PLAN).map(n=>[n,[]]));
  datasets.account=[Object.fromEntries(CATEGORY_PLAN.account.columns.map(c=>[c,c==='id'?accountId:null]))];
  const client={async query(sql){queries.push(sql);if(sql===failAt)throw error;
    if(sql.startsWith('SELECT current_user'))return {rowCount:1,rows:[{current_role:'basubasa_dsr_export_reader',login_role:'basubasa_dsr_export_reader'}]};
    if(sql===CATALOG_SQL)return {rowCount:1,rows:[{catalog}]};
    if(sql.includes('read_scoped_snapshot'))return {rowCount:1,rows:[{snapshot:{requestId,accountId,coverage:'scoped_core_only_not_full',datasets}}]};
    return {rowCount:0,rows:[]};},release(e){releases.push(e);}};
  return {args:{pool:{connect:async()=>client},requestId,accountId,ticket:Buffer.alloc(32),expectedCatalogBytes:bytes,
    expectedCatalogSha256:crypto.createHash('sha256').update(bytes).digest('hex')},queries,releases,error,catalog,datasets};
}
test('catalog and existing gateway use one repeatable-read transaction',async()=>{const f=setup();const r=await readCatalogBoundScopedDsr(f.args);assert.equal(r.ready,false);assert.equal(f.queries[0],'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');assert.equal(f.queries.at(-1),'COMMIT');assert.equal(f.queries.filter(q=>q===CATALOG_SQL).length,2);assert.deepEqual(f.releases,[undefined]);});
test('drift stops before consuming ticket',async()=>{const f=setup();f.catalog[0].rls=true;await assert.rejects(readCatalogBoundScopedDsr(f.args),/schema drift/);assert.ok(!f.queries.some(q=>q.includes('read_scoped_snapshot')));assert.equal(f.queries.at(-1),'ROLLBACK');assert.equal(f.releases.length,1);});
test('bad pin never opens connection',async()=>{const f=setup();f.args.expectedCatalogSha256='a'.repeat(64);await assert.rejects(readCatalogBoundScopedDsr(f.args),/invalid catalog-bound/);assert.equal(f.queries.length,0);});
test('uncertain commit discarded with no rollback or replay',async()=>{const f=setup('COMMIT');await assert.rejects(readCatalogBoundScopedDsr(f.args),e=>e===f.error);assert.ok(!f.queries.includes('ROLLBACK'));assert.deepEqual(f.releases,[f.error]);assert.equal(f.queries.filter(q=>q==='COMMIT').length,1);});
test('failed BEGIN discarded exactly once',async()=>{const f=setup('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');await assert.rejects(readCatalogBoundScopedDsr(f.args),e=>e===f.error);assert.deepEqual(f.releases,[f.error]);assert.equal(f.queries.length,1);});
test('cross-account row rolls back consumed ticket',async()=>{const f=setup();f.datasets.account[0].id=f.args.requestId;await assert.rejects(readCatalogBoundScopedDsr(f.args),/cross-account/);assert.equal(f.queries.at(-1),'ROLLBACK');assert.equal(f.releases.length,1);});
