'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');
const root=path.resolve(__dirname,'..'),bytes=fs.readFileSync(path.join(root,'lab-concurrency-dependencies.json'));
const hash=crypto.createHash('sha256').update(bytes).digest('hex'),manifest=JSON.parse(bytes);
const {build}=require('../tools/build-attachment-dependency-manifest.cjs');
test('real installed dependency inventory matches independently rebuilt file hashes',()=>{
 assert.deepEqual(build(path.join(root,'lab-concurrency-dependencies')),manifest);
 assert.equal(manifest.packages.filter(p=>p.installed).length,13);
 assert.equal(Object.keys(manifest.files).length,128);
});
test('real lockfile pins pg and every package to TLS registry sources with integrity',()=>{
 assert.equal(manifest.packages.find(p=>p.path==='node_modules/pg').version,'8.23.1');
 for(const p of manifest.packages){assert.ok(p.resolved.startsWith('https://registry.npmjs.org/'));assert.match(p.integrity,/^sha512-/);}
 assert.equal(manifest.packages.find(p=>p.path==='node_modules/pg-cloudflare').installed,false);
});
test('launcher validates actual dependency inventory without opening connections',()=>{
 const r=cp.spawnSync(process.execPath,[path.join(root,'tools/attachment-concurrency-child.cjs'),'--validate-dependencies'],{input:hash,env:{},encoding:'utf8',timeout:10000});
 assert.equal(r.status,0,r.stdout);assert.equal(r.stdout.trim(),'DEPENDENCIES_VERIFIED');
});
test('real pg driver loads with global fallback prohibited and sockets disabled',()=>{
 const r=cp.spawnSync(process.execPath,[path.join(root,'tools/attachment-concurrency-child.cjs'),'--validate-driver'],{input:hash,env:{},encoding:'utf8',timeout:10000});
 assert.equal(r.status,0,r.stdout);assert.equal(r.stdout.trim(),'PG_DRIVER_LOADED_WITHOUT_CONNECTION');
});
