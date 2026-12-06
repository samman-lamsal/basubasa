'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateNotice,validateAppeal,validateNote,publicUrl,UUID}=require('../services/copyrightValidation');
const id='bd493631-dedb-49a0-9c93-3447fafc949b';
const good={targetType:'post',targetId:id,legalName:'Legal Rights Holder',
 workDescription:'An original article and artwork owned by the claimant.',
 rightsExplanation:'I created the original material. This copy reproduces it without my permission.',
 signature:'Legal Rights Holder',goodFaith:true,accuracy:true,evidenceUrl:'https://example.com/original'};
test('valid copyright notice and signatures',()=>{
 assert.equal(validateNotice(good).targetId,id);
 assert.equal(validateNotice({...good,targetType:'reel'}).targetType,'reel');
 assert.ok(UUID.test(id));
});
test('no unauthorized case fields or incomplete sworn statements',()=>{
 for(const patch of [{targetType:'story'},{targetId:'not-uuid'},{goodFaith:false},
  {accuracy:false},{signature:' '},{legalName:''},{rightsExplanation:'short'},
  {workDescription:'a'},{adminOverride:true}]){
  assert.equal(validateNotice({...good,...patch}),null,JSON.stringify(patch));
 }
 assert.equal(validateNotice(null),null);
 assert.equal(validateNotice([]),null);
});
test('URL validation restricts to public-formatted HTTPS only, never fetched',()=>{
 assert.equal(publicUrl('javascript:alert(1)'),false);
 assert.equal(publicUrl('http://example.com'),false);
 assert.equal(publicUrl('https://localhost/private'),false);
 assert.equal(publicUrl('https://127.0.0.1/x'),false);
 assert.equal(publicUrl('https://user:pass@example.com/a'),false);
 assert.equal(publicUrl('https://example.com/a'),'https://example.com/a');
 assert.equal(publicUrl(null),null);
});
test('appeals and reviewer notes require meaningful signed text',()=>{
 assert.deepEqual(validateAppeal({statement:'This material is my own original photograph and I can provide the source files.',signature:'Owner Name',goodFaith:true}),{
  statement:'This material is my own original photograph and I can provide the source files.',signature:'Owner Name'});
 assert.equal(validateAppeal({statement:'x',signature:'Owner Name',goodFaith:true}),null);
 assert.equal(validateAppeal({statement:'This is clearly an error made during moderation review.',signature:'Owner Name',goodFaith:false}),null);
 assert.equal(validateNote({note:'Reviewer checked the documented ownership.'}),'Reviewer checked the documented ownership.');
 assert.equal(validateNote({note:'too short'}),null);
 assert.equal(validateNote({note:'Reviewer checked the documented ownership.',status:'removed'}),null);
});
