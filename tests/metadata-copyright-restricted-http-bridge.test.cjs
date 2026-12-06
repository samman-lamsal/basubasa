'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {makeMetadataOnlyCopyrightHttpHandler}=require('../review_proposals/metadataOnlyCopyrightHttpHandler_REVIEW_ONLY.cjs');
const root=path.resolve(__dirname,'..');
const user={id:crypto.randomUUID(),sessionId:crypto.randomUUID(),authVersion:2};
const body=()=>({targetType:'post',targetId:crypto.randomUUID(),legalName:'Synthetic rights owner',
 workDescription:'An original work with sufficient description.',
 rightsExplanation:'I hold the rights to the original artistic work described herein.',
 signature:'Synthetic rights owner',goodFaith:true,accuracy:true});
const accepted=()=>({outcome:'accepted',receipt:crypto.randomUUID(),mediaPreserved:false,storagePresence:'not_verified'});
function makeRes(){return {code:null,body:null,headers:null,set(h){this.headers=h;return this;},status(c){this.code=c;return this;},json(b){this.body=b;return this;}};}
async function send(pool,actor=user,payload=body(),enabled=true){
 const res=makeRes();
 const h=makeMetadataOnlyCopyrightHttpHandler({pool,enabled:()=>enabled});
 await h({user:actor,body:payload},res);return res;
}
test('handler default routes exclusively through single signed capability statement',async()=>{
 const key='8f'.repeat(32); const old=process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX;
 const queries=[]; const target=body();
 process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX=key;
 try {
  const res=await send({query:async(sql,params)=>{queries.push({sql,params});return {rowCount:1,rows:[{result:accepted()}]};}},user,target);
  assert.equal(res.code,202);assert.equal(res.body.receipt.mediaPreserved,false);
  assert.equal(queries.length,1);
  assert.equal(queries[0].sql,'SELECT public.basubasa_metadata_rights_write_capability_v1($1::text,$2::text) AS result');
  const [signed,mac]=queries[0].params; const data=JSON.parse(signed);
  assert.equal(data[0],'basubasa-rights-write-v1');assert.equal(data[1],user.id);assert.equal(data[2],user.sessionId);assert.equal(data[3],user.authVersion);
  assert.equal(data[5],target.targetId);assert.equal(data[6],target.legalName);
  assert.equal(mac,crypto.createHmac('sha256',Buffer.from(key,'hex')).update(signed).digest('hex'));
  assert.equal(res.body.receipt.storagePresence,'not_verified');
 } finally {if(old===undefined)delete process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX;else process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX=old;}
});
test('missing signing key fails closed with sanitized 503 and no database query',async()=>{
 const old=process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX;delete process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX;
 const oldLog=console.error;const logs=[];console.error=(s)=>logs.push(s);
 try {const res=await send({query:async()=>{throw Error('SHOULD NOT QUERY');}});
  assert.equal(res.code,503);assert.deepEqual(logs,['Metadata-only copyright intake unavailable']);
  assert.equal(JSON.stringify(res.body).includes('SHOULD'),false);
 } finally{console.error=oldLog;if(old!==undefined)process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX=old;}
});
test('bare account ID and forged body actor cannot invoke signer',async()=>{
 let called=0;const pool={query:async()=>{called++;throw Error('unsafe query');}};
 const unauth=await send(pool,{id:user.id},body());assert.equal(unauth.code,401);
 const forged=await send(pool,user,{...body(),accountId:user.id});assert.equal(forged.code,400);
 assert.equal(called,0);
});
test('disabled adapter does not query restricted capability',async()=>{
 const r=await send({query:()=>{throw Error('should not query');}},user,body(),false);
 assert.equal(r.code,404);
});
test('unknown database outcome or invented preservation returns sanitized error',async()=>{
 const key='55'.repeat(32);const old=process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX;
 process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX=key;
 try{
  for(const result of [{outcome:'accepted',receipt:crypto.randomUUID(),mediaPreserved:true,storagePresence:'not_verified'},
    {outcome:'invented'}, {outcome:'accepted',receipt:'invalid',mediaPreserved:false,storagePresence:'not_verified'}]){
    const oldLog=console.error;console.error=()=>{};
    try{const r=await send({query:async()=>({rowCount:1,rows:[{result}]})});assert.equal(r.code,503);}finally{console.error=oldLog;}
  }
 }finally{if(old===undefined)delete process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX;else process.env.BASUBASA_RIGHTS_CAPABILITY_KEY_HEX=old;}
});
test('review route is unmounted and has no direct table writer fallback',()=>{
 const server=fs.readFileSync(path.join(root,'backend/server.js'),'utf8');
 const adapter=fs.readFileSync(path.join(root,'review_proposals/metadataOnlyCopyrightHttpHandler_REVIEW_ONLY.cjs'),'utf8');
 const router=fs.readFileSync(path.join(root,'review_proposals/metadataOnlyCopyrightExpressRouter_REVIEW_ONLY.cjs'),'utf8');
 assert.doesNotMatch(server,/metadataOnlyCopyrightExpressRouter_REVIEW_ONLY|metadataOnlyCopyrightHttpHandler_REVIEW_ONLY/);
 assert.doesNotMatch(adapter,/submitMetadataOnlyNotice|pool\.connect\(/);
 assert.match(adapter,/submitMetadataRightsViaCapability/);
 assert.match(router,/requireAuth,makeMetadataOnlyCopyrightHttpHandler/);
});
