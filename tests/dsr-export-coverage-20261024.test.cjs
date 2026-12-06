'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {verifyExportCoverage} = require('../backend/services/dsrExportCoverage');
// Synthetic approval is confined to this offline unit fixture, never production wiring.
function fixture(change = () => {}) {
  const inventory = {schema:'basubasa-dsr-coverage-inventory-v1',status:'approved',
    approvalReference:'OFFLINE_UNIT_FIXTURE_ONLY',sourcePins:{'schema.sql':'a'.repeat(64)},
    tables:[{name:'accounts',disposition:'include',rationale:'Synthetic own data',categories:[
      {name:'account',columns:['id','email'],ownershipRule:'id matches authenticated subject'}]}]};
  inventory.catalog=[{name:'accounts',kind:'r',rls:false,force_rls:false,
    columns:[{name:'id',type:'uuid',nullable:false},{name:'email',type:'text',nullable:true}],constraints:[]}];
  inventory.tables[0].columns=['id','email'].map(name=>({name,classification:'exportable',approval:'approved'}));
  const observedCatalog=structuredClone(inventory.catalog);
  const datasets = {account:[{id:'synthetic',email:'synthetic@example.invalid'}]};
  change(inventory,datasets);
  const inventoryBytes = Buffer.from(JSON.stringify(inventory));
  return {inventoryBytes, approvedInventorySha256:crypto.createHash('sha256').update(inventoryBytes).digest('hex'),
    sourcePins:{'schema.sql':'a'.repeat(64)},datasets,observedCatalog};
}
test('valid coverage produces counts and digests but never writer readiness', () => {
  const args=fixture(), result=verifyExportCoverage(args);
  assert.equal(result.ready,false); assert.equal(result.coverageValidated,true);
  assert.equal(result.manifest.account.rows,1);
  assert.equal(result.manifest.account.sha256,crypto.createHash('sha256').update(JSON.stringify(args.datasets.account)).digest('hex'));
});
test('draft cannot authorize completeness',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.status='draft')),/not been approved/));
test('missing approval reference rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.approvalReference='')),/not been approved/));
test('inventory tampering rejected',()=>{const a=fixture();a.inventoryBytes[0]=32;assert.throws(()=>verifyExportCoverage(a),/hash mismatch/);});
test('schema drift rejected',()=>{const a=fixture();a.sourcePins['schema.sql']='b'.repeat(64);assert.throws(()=>verifyExportCoverage(a),/source drift/);});
test('new unclassified schema source rejected',()=>{const a=fixture();a.sourcePins['new.sql']='b'.repeat(64);assert.throws(()=>verifyExportCoverage(a),/source drift/);});
test('pending table rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables[0].disposition='pending')),/unresolved/));
test('missing category rejected',()=>assert.throws(()=>verifyExportCoverage(fixture((i,d)=>delete d.account)),/coverage mismatch/));
test('unexpected category rejected',()=>assert.throws(()=>verifyExportCoverage(fixture((i,d)=>d.sessions=[])),/coverage mismatch/));
test('secret projection rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables[0].categories[0].columns.push('password_hash'))),/invalid projection/));
test('unreviewed row column rejected',()=>assert.throws(()=>verifyExportCoverage(fixture((i,d)=>d.account[0].extra='private')),/projection mismatch/));
test('duplicate table rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables.push(i.tables[0]))),/duplicate table/));
test('empty category counts as covered',()=>assert.equal(verifyExportCoverage(fixture((i,d)=>d.account=[])).manifest.account.rows,0));
test('row overflow rejected without truncation',()=>assert.throws(()=>verifyExportCoverage(fixture((i,d)=>d.account=Array(2501).fill(d.account[0]))),/row limit/));
test('size overflow rejected',()=>assert.throws(()=>verifyExportCoverage(fixture((i,d)=>d.account[0].email='x'.repeat(4*1024*1024))),/size limit/));
test('caller cannot raise row ceiling',()=>assert.throws(()=>verifyExportCoverage({...fixture(),maxRows:2501}),/invalid datasets/));
test('omitted table name rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>delete i.tables[0].name)),/invalid or duplicate table/));
test('null category rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables[0].categories=[null])),/invalid projection/));
test('catalog required even when source hashes match',()=>assert.throws(()=>verifyExportCoverage({...fixture(),observedCatalog:undefined}),/catalog unavailable/));
test('new database column fails closed',()=>{const a=fixture();a.observedCatalog[0].columns.push({name:'private_note',type:'text',nullable:true});assert.throws(()=>verifyExportCoverage(a),/schema drift/);});
test('column type drift rejected',()=>{const a=fixture();a.observedCatalog[0].columns[0].type='text';assert.throws(()=>verifyExportCoverage(a),/schema drift/);});
test('constraint drift rejected',()=>{const a=fixture();a.observedCatalog[0].constraints=['CHECK (false)'];assert.throws(()=>verifyExportCoverage(a),/schema drift/);});
test('RLS drift rejected',()=>{const a=fixture();a.observedCatalog[0].rls=true;assert.throws(()=>verifyExportCoverage(a),/schema drift/);});
test('unresolved column policy rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables[0].columns[0].classification='policy-review')),/unresolved column/));
test('excluded field cannot appear in projection',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables[0].columns[0].classification='internal-only')),/undisclosed column/));
test('unclassified column rejected',()=>assert.throws(()=>verifyExportCoverage(fixture(i=>i.tables[0].columns.pop())),/unclassified database column/));
