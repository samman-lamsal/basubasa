'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const policy=require('../backend/services/accessTokenPolicy');
function fixture(){
 let handler;const calls=[];const router={use(){},get(route,...handlers){assert.equal(route,'/');handler=handlers.at(-1);}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/routes/search.js'),'utf8'),{module,Buffer,require(name){
  if(name==='express')return {Router:()=>router};
  if(name==='../db')return {async query(sql,values){calls.push({sql,values});return {rowCount:0,rows:[]};}};
  if(name==='../services/safeErrorLog')return {logError(){}};
  if(name==='../services/accessTokenPolicy')return policy;
  if(name==='../middleware/optionalAuth')return ()=>{};
  if(name==='../services/postIdentity')return {policy:{postMode:"'normal'"},readableCommentIdentitySQL:'TRUE',readablePostIdentitySQL:'TRUE',publicAuthor(){assert.fail('empty data');}};
  if(name==='../services/mediaPlaybackReference')return {};
  throw Error('Unexpected import '+name);
 }});
 return {calls,async run(query){const res={statusCode:200,status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};
  await handler({query,user:null},res);return res;}};
}
const cursor=(id='b580a659-42bf-4ff9-8ac0-0c6144755cc8')=>Buffer.from(JSON.stringify({t:'2026-10-18T00:00:00Z',id})).toString('base64url');
for(const [name,query] of [
 ['oversized search',{q:'x'.repeat(257)}],['oversized whitespace search',{q:' '.repeat(257)}],
 ['oversized cursor',{q:'hello',cursor:'x'.repeat(513)}],
 ['malformed base64',{q:'hello',cursor:'%%%'}],
 ['invalid JSON',{q:'hello',cursor:Buffer.from('not json').toString('base64url')}],
 ['foreign SQL-shaped cursor',{q:'hello',cursor:cursor("' OR 1=1 --")}]
])test(`${name} refused before database query`,async()=>{
 const f=fixture();const res=await f.run(query);assert.equal(res.statusCode,400);assert.equal(f.calls.length,0);
});
test('valid cursor and maximum search length preserve successful empty results',async()=>{
 const f=fixture();const res=await f.run({q:'x'.repeat(256),cursor:cursor()});
 assert.equal(res.statusCode,200);assert.equal(res.body.success,true);assert.equal(f.calls.length,2);
});
test('SQL-shaped search remains a parameter, never query interpolation',async()=>{
 const f=fixture();const q="'; DROP TABLE accounts; --";const res=await f.run({q});
 assert.equal(res.statusCode,200);
 for(const call of f.calls){assert.equal(call.sql.includes(q),false);assert.ok(call.values.includes('%'+q+'%'));}
});
