'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {assertRuntimeSecurity}=require('../backend/services/runtimeSecurity');
test('official patched floors and later patches on reviewed lines pass',()=>{
 for(const v of ['22.23.5','24.22.3','26.13.1','v24.22.4','24.23.0'])assert.equal(assertRuntimeSecurity(v),true);
});
test('known old runtime and unsupported lines fail closed',()=>{
 for(const v of ['24.15.0','22.23.4','24.22.2','26.13.0','26.12.1','20.99.99','25.0.0','27.0.0'])
  assert.throws(()=>assertRuntimeSecurity(v),{code:'NODE_SECURITY_UPDATE_REQUIRED'});
});
test('malformed and prerelease versions do not bypass security floors',()=>{
 for(const v of [undefined,null,24,{},'24.22.1-rc.1','24.22.1\n','24.22.1+custom','24.99999999999999999999.1'])
  assert.throws(()=>assertRuntimeSecurity(v),{code:'NODE_SECURITY_UPDATE_REQUIRED'});
});
test('entrypoint remains inert and rejects old runtime before secrets or connections',()=>{
 const calls=[],module={exports:{}};
 const source=fs.readFileSync(path.join(__dirname,'../backend/server.js'),'utf8');
 vm.runInNewContext(source,{module,exports:module.exports,
  process:{versions:{node:'24.15.0'}},require:name=>{
   calls.push(name);
   if(name==='./app')return {createApp(){throw Error('Must not construct app');}};
   if(name==='./services/runtimeSecurity')return {assertRuntimeSecurity};
   throw Error('Forbidden import: '+name);
  }});
 assert.deepEqual(calls,['./app']);
 assert.throws(()=>module.exports.start(),{code:'NODE_SECURITY_UPDATE_REQUIRED'});
 assert.deepEqual(calls,['./app','./services/runtimeSecurity']);
});
