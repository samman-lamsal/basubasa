'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {reserveUploadAttempt,limitAccountUpload,SQL}=require('../review_proposals/uploadRateCapability_REVIEW_ONLY.cjs');
const root=path.resolve(__dirname,'..');
const id='ca866d45-a2ec-4a62-9101-a723cf9b02a3';
function response(){return {statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this},status(v){this.statusCode=v;return this},json(v){this.data=v;return this}};}
test('rate capability accepts only valid authenticated account IDs and expected kinds',async()=>{
 let n=0;const client={async query(){n++;return {rowCount:1,rows:[{allowed:true}]};}};
 for(const account of [undefined,null,'','nope', '00000000-0000-0000-0000-000000000000']){
  await assert.rejects(reserveUploadAttempt(account,'image',client),{code:'UPLOAD_RATE_CAPABILITY_DENIED'});
 }
 await assert.rejects(reserveUploadAttempt(id,'user',client),{code:'UPLOAD_RATE_CAPABILITY_DENIED'});
 assert.equal(n,0);
});
test('rate capability uses only one parameterized SQL function and returns strict boolean',async()=>{
 let n=0;
 for(const allow of [true,false]){
  assert.equal(await reserveUploadAttempt(id,'image',{async query(sql,args){
   n++;assert.equal(sql,SQL);assert.deepEqual(args,[id,'image']);return {rowCount:1,rows:[{allowed:allow}]};
  }}),allow);
 }
 assert.equal(n,2);
 for(const r of [null,{rowCount:0,rows:[]},{rowCount:1,rows:[{allowed:1}]},
  {rowCount:2,rows:[{allowed:true},{allowed:true}]},{rowCount:1,rows:[{}]}]){
  await assert.rejects(reserveUploadAttempt(id,'image',{async query(){return r;}}),{code:'UPLOAD_RATE_CAPABILITY_DENIED'});
 }
});
test('HTTP capability middleware passes verified principal only, never request body owner',async()=>{
 const calls=[];const client={async query(sql,args){calls.push({sql,args});return {rowCount:1,rows:[{allowed:true}]};}};
 const req={user:{id},body:{accountId:'6a26fe49-9e42-4352-98bc-84bcf81acc91'}};
 let next=0;await limitAccountUpload('avatar',client)(req,response(),()=>{next++;});
 assert.equal(next,1);assert.deepEqual(calls,[{sql:SQL,args:[id,'avatar']}]);
});
test('exhausted quota responds 429 with retry-after without advancing route',async()=>{
 const client={async query(){return {rowCount:1,rows:[{allowed:false}]};}};
 const res=response();let next=0;
 await limitAccountUpload('image',client)({user:{id}},res,()=>{next++;});
 assert.equal(next,0);assert.equal(res.statusCode,429);
 assert.equal(res.data.limitPerHour,20);assert.equal(res.headers['Cache-Control'],'no-store');
 assert.ok(Number(res.headers['Retry-After'])>=1);
});
test('invalid account and database permission failures fail closed, without leaking SQL',async()=>{
 let calls=0;const client={async query(){calls++;throw Object.assign(Error('secret SQL'),{code:'42501'});}};
 const middleware=limitAccountUpload('reel',client);
 let res=response();await middleware({},res,()=>assert.fail('unexpected next'));
 assert.equal(res.statusCode,401);assert.equal(calls,0);
 res=response();await middleware({user:{id}},res,()=>assert.fail('unexpected next'));
 assert.equal(res.statusCode,503);assert.ok(!JSON.stringify(res.data).includes('secret'));
 assert.equal(res.headers['Cache-Control'],'no-store');
});
test('review SQL restricts web role to function EXECUTE, denies table ownership and direct privileges',()=>{
 const sql=fs.readFileSync(path.join(root,'review_proposals/20261018_upload_rate_execute_only_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/SECURITY DEFINER/);assert.match(sql,/SET search_path = pg_catalog, pg_temp/);
 assert.match(sql,/CREATE ROLE basubasa_upload_rate_owner NOLOGIN NOINHERIT/);
 assert.match(sql,/REVOKE ALL ON public\.basubasa_upload_rate_counters FROM __RUNTIME__, PUBLIC/);
 assert.match(sql,/GRANT EXECUTE ON FUNCTION public\.basubasa_reserve_upload_attempt_review_v1/);
 assert.match(sql,/Web runtime owns upload-rate table/);
 assert.match(sql,/has_column_privilege/);
 assert.match(sql,/REVOKE SELECT\(account_id/);
 assert.match(sql,/pg_has_role\('__RUNTIME__','basubasa_upload_rate_owner','MEMBER'\)/);
 assert.match(sql,/has_table_privilege\('__RUNTIME__'/);
 assert.match(sql,/ON CONFLICT \(account_id,upload_kind\)/);
 assert.match(sql,/WHEN 'image' THEN 20[\s\S]*WHEN 'avatar' THEN 10[\s\S]*WHEN 'reel' THEN 3/);
 assert.doesNotMatch(sql,/\bDELETE FROM\b/i);
});
test('review adapter is not active; installed middleware and migration unchanged',()=>{
 const route=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8');
 const middleware=fs.readFileSync(path.join(root,'backend/middleware/accountUploadLimiter.js'),'utf8');
 const migration=fs.readFileSync(path.join(root,'backend/migrations/20261012_account_upload_rate_limits.sql'),'utf8');
 for(const src of [route,middleware,migration]){
  assert.doesNotMatch(src,/uploadRateCapability_REVIEW_ONLY|basubasa_reserve_upload_attempt_review_v1/);
 }
 assert.match(route,/gatedImageUploadLimiter\("image"\)/);
 assert.match(route,/gatedImageUploadLimiter\("avatar"\)/);
 assert.match(fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
});
