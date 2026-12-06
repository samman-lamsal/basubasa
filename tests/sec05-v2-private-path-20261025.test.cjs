'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),old='tools/sec05-pg18-current-20261025',next='tools/sec05-pg18-v2-20261025';
function guard(dir,host,port=58472){
  const text=fs.readFileSync(path.join(root,dir,'cases.cjs'),'utf8');
  const preamble=text.slice(0,text.indexOf('process.env.BASUBASA_AUTH_CAPABILITY_KEY_HEX'));
  let connections=0;
  const sandbox={process:{env:{PG_SOCKET_DIR:host,PG_PORT:String(port)}},require:name=>{
    if(name==='node:assert/strict')return assert;
    if(name==='pg')return {Pool:class {constructor(){connections++;throw Error('NO_CONNECTION_ALLOWED');}}};
    throw Error('UNEXPECTED_IMPORT');
  }};
  try{vm.runInNewContext(preamble,sandbox);return true;}finally{assert.equal(connections,0);}
}
test('original source reproduces the saved startup rejection without a database',()=>{
  const runner=fs.readFileSync(path.join(root,old,'run.py'),'utf8');
  const prefix=runner.match(/^PREFIX = '([^']+)'/m)[1];
  assert.throws(()=>guard(old,`/home/synthetic/${prefix}abcdefgh/socket`),/FRESH_PRIVATE_SEC05_LAB_REQUIRED/);
});
test('V2 accepts exactly its runner private-socket prefix and pinned port',()=>{
  const runner=fs.readFileSync(path.join(root,next,'run.py'),'utf8');
  const prefix=runner.match(/^PREFIX = '([^']+)'/m)[1];
  assert.equal(guard(next,`/home/synthetic/${prefix}abcdefgh/socket`),true);
});
test('V2 rejects main socket, TCP, old prefixes, traversal, newline and wrong port',()=>{
  const valid='/home/synthetic/basubasa-sec05-pg18-v2-20261025-abcdefgh/socket';
  for(const h of ['/var/run/postgresql','127.0.0.1',undefined,
    '/home/synthetic/basubasa-sec05-pg18-current-20261025-abcdefgh/socket',
    '/home/synthetic/basubasa-sec05-current-20261025-abcdefgh/socket',
    valid.replace('/synthetic/','/../'),valid.replace('abcdefgh','../elsewhere'),valid+'\n'])
    assert.throws(()=>guard(next,h),/FRESH_PRIVATE_SEC05_LAB_REQUIRED/);
  assert.throws(()=>guard(next,valid,5432),/FRESH_PRIVATE_SEC05_LAB_REQUIRED/);
});
