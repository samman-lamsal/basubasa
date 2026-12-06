'use strict';
// Coverage validation only. This is not a collector, approval authority, or
// Stage 4 ready:true attestation. A trusted generator must also enforce database
// authorization, a consistent snapshot and ownership of every exported row.
const crypto = require('node:crypto');
const {MAX_EXPORT_BYTES} = require('./dsrExportEnvelope');
const {verifySchemaCatalog} = require('./dsrSchemaCatalog');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const identifier = {test: value => typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value)};
const forbidden = /(password|secret|token|private_key|object_key|encrypted|evidence_preserved_ref)/i;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
function fail(message) { throw new Error(`DSR coverage: ${message}`); }

function verifyExportCoverage({inventoryBytes, approvedInventorySha256, sourcePins,
  datasets, observedCatalog, maxRows = 2500} = {}) {
  if (!Buffer.isBuffer(inventoryBytes) || !/^[a-f0-9]{64}$/.test(approvedInventorySha256 || '') ||
      sha256(inventoryBytes) !== approvedInventorySha256) fail('approved inventory hash mismatch');
  const inventory = JSON.parse(inventoryBytes.toString('utf8'));
  if (inventory.schema !== 'basubasa-dsr-coverage-inventory-v1' || inventory.status !== 'approved' ||
      typeof inventory.approvalReference !== 'string' || !inventory.approvalReference.trim())
    fail('inventory has not been approved');
  if (!inventory.sourcePins || !sourcePins || !Object.keys(inventory.sourcePins).length ||
      Object.keys(inventory.sourcePins).length !== Object.keys(sourcePins).length ||
      Object.entries(inventory.sourcePins).some(([path, hash]) =>
        !/^[a-f0-9]{64}$/.test(hash) || !own(sourcePins, path) || sourcePins[path] !== hash))
    fail('schema source drift');
  if (!Array.isArray(inventory.tables) || !inventory.tables.length) fail('empty inventory');
  const catalogSha256=verifySchemaCatalog(inventory.catalog,observedCatalog);
  const catalogTables=new Map(observedCatalog.map(t=>[t.name,t]));
  if (!datasets || typeof datasets !== 'object' || Array.isArray(datasets) ||
      !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 2500) fail('invalid datasets or limit');
  const seenTables = new Set(), categories = new Map();
  for (const table of inventory.tables) {
    if (!table || !identifier.test(table.name) || seenTables.has(table.name)) fail('invalid or duplicate table');
    seenTables.add(table.name);
    const actual=catalogTables.get(table.name);
    if(!actual||!Array.isArray(table.columns)||table.columns.length!==actual.columns.length||
      new Set(table.columns.map(c=>c.name)).size!==table.columns.length||
      actual.columns.some(c=>!table.columns.some(p=>p.name===c.name)))fail('unclassified database column');
    if(table.columns.some(c=>!['exportable','restricted/redacted','internal-only'].includes(c.classification)||c.approval!=='approved'))
      fail('unresolved column policy');
    if (!['include', 'exclude'].includes(table.disposition) ||
        typeof table.rationale !== 'string' || !table.rationale.trim()) fail('unresolved table classification');
    if (!Array.isArray(table.categories)) fail('invalid categories');
    if (table.disposition === 'exclude' && table.categories.length) fail('excluded table has categories');
    if (table.disposition === 'include' && !table.categories.length) fail('included table has no projection');
    for (const category of table.categories) {
      if (!category || !identifier.test(category.name) || categories.has(category.name) ||
          !Array.isArray(category.columns) || !category.columns.length ||
          new Set(category.columns).size !== category.columns.length ||
          category.columns.some(c => !identifier.test(c) || forbidden.test(c)) ||
          typeof category.ownershipRule !== 'string' || !category.ownershipRule.trim())
        fail('invalid projection or ownership rule');
      if(category.columns.some(name=>!table.columns.some(c=>c.name===name&&c.classification==='exportable')))
        fail('projection includes undisclosed column');
      categories.set(category.name, {table: table.name, ...category});
    }
  }
  if(catalogTables.size!==inventory.tables.length)fail('unclassified database table');
  if (!categories.size || Object.keys(datasets).length !== categories.size ||
      Object.keys(datasets).some(name => !categories.has(name))) fail('category coverage mismatch');
  const manifest = {};
  for (const [name, category] of categories) {
    if (!own(datasets, name) || !Array.isArray(datasets[name]) || datasets[name].length > maxRows)
      fail('missing category or row limit exceeded');
    for (const row of datasets[name]) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          Object.keys(row).length !== category.columns.length ||
          Object.keys(row).some(c => !category.columns.includes(c))) fail('projection mismatch');
    }
    const encoded = JSON.stringify(datasets[name]);
    manifest[name] = {table: category.table, rows: datasets[name].length, sha256: sha256(encoded)};
  }
  // Check with manifest overhead; the eventual full envelope must also be bounded.
  const bytes = Buffer.byteLength(JSON.stringify({manifest, datasets}));
  if (bytes > MAX_EXPORT_BYTES) fail('export size limit exceeded');
  return {inventorySha256: approvedInventorySha256, catalogSha256, manifest, bytes,
    coverageValidated: true, ready: false};
}
module.exports = {verifyExportCoverage};
