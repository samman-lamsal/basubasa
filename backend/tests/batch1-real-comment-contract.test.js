"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const U=(n)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const root=path.resolve(__dirname,'..');
const pairs=[['normal','normal'],['normal','anonymous'],['anonymous','anonymous']];
test('V2 matches actual contract, signs requested mode and rejects identity escalation', async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-real-contract-'));
  try {
    fs.mkdirSync(path.join(dir,'services'));
    for(const f of ['createCommentV2.js','commentCreateV2Contract.js','commentCreationProof.js','identitySchemaReadiness.js'])
      fs.copyFileSync(path.join(root,'services',f),path.join(dir,'services',f));
    fs.writeFileSync(path.join(dir,'db.js'),"module.exports={query:()=>{throw new Error('unused')}};");
    const contract=require(path.join(dir,'services','commentCreateV2Contract.js'));
    const mod=require(path.join(dir,'services','createCommentV2.js'));
    const req=(accountType,authorMode)=>({user:{id:U(1),sessionId:U(2),authVersion:3,accountType},body:{postId:U(3),content:'hello',authorMode},get:()=>U(4)});
    const res=()=>({code:null,body:null,status(n){this.code=n;return this},json(v){this.body=v;return this}});
    for(const [accountType,authorMode] of pairs){
      assert.equal(contract.resolveAuthorMode(accountType,authorMode),authorMode);
      let sent=0;
      const h=mod.createHandlerForTest({gates:{IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:true},signingKey:()=> 'a'.repeat(64),clock:()=>123456,query:async(sql,p)=>{
        sent++;assert.match(sql,/basubasa_comment_create_v2/);assert.equal(p[7],authorMode);
        const identity={accountId:U(1),contextId:U(3),accountType,mode:authorMode};
        if(authorMode==='anonymous') Object.assign(identity,{aliasId:U(5),aliasAccountId:U(1),aliasContextId:U(3),alias:'anon_12345678'});
        else Object.assign(identity,{aliasId:null,alias:null,aliasAccountId:null,aliasContextId:null,profileAccountId:U(1),username:'known',displayName:'Known'});
        return {rowCount:1,rows:[{result:{outcome:'created',id:U(6),postId:U(3),parentCommentId:null,content:'hello',createdAt:'2026-10-31T00:00:00Z',identity}}]};
      }});
      const r=res();await h(req(accountType,authorMode),r);
      assert.equal(r.code,201,JSON.stringify(r.body));assert.equal(sent,1);
      assert.equal(r.body.comment.author.type,authorMode);
      assert.ok(!JSON.stringify(r.body.comment).includes(U(1)));
    }
    let called=0;
    const h=mod.createHandlerForTest({gates:{IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:true},signingKey:()=>{called++;return 'a'.repeat(64)},clock:()=>123456,query:async()=>{called++;throw new Error('not allowed')}});
    const r=res();await h(req('anonymous','normal'),r);
    assert.equal(r.code,400);assert.equal(called,0);
  } finally {fs.rmSync(dir,{recursive:true,force:true})}
});
