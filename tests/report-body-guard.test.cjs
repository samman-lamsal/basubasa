'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const guard=require('../backend/middleware/reportBodyGuard');
function run(body,path='/api/reports',method='POST'){
 let next=0;const res={set(){return this;},status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
 guard({body,path,method},res,()=>next++);return {next,res};
}
for(const [label,body] of [['absent',undefined],['null',null],['array',[]],['string','private'],['number',1],['boolean',true]])
 test(`${label} report body returns 400 before the report handler`,()=>{
  const r=run(body);assert.equal(r.next,0);assert.equal(r.res.code,400);
  assert.equal(r.res.body.error,'Report body must be a JSON object');
 });
test('object body continues to existing target validation and authorization unchanged',()=>{
 assert.equal(run({}).next,1);assert.equal(run({reason:'copyright'}).next,1);
});
test('case and trailing-slash variants remain guarded; other workflows unchanged',()=>{
 assert.equal(run(null,'/API/REPORTS/').res.code,400);
 assert.equal(run(null,'/api/reports/stories').next,1);
 assert.equal(run(null,'/api/copyright/notices').next,1);
 assert.equal(run(null,'/api/reports','GET').next,1);
});
