'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {processDsrAdminMutation}=require('../backend/services/privacyDsrAdminMutation');
const {runAuthorizedAdminMutation}=require('../backend/services/adminMutationAuthorization');
const user={id:'11111111-1111-4111-8111-111111111111',sessionId:'22222222-2222-4222-8222-222222222222',authVersion:0};
for(const kind of ['dsr','report'])for(const invalidAt of [2,3])test(`${kind}: expired session at recheck ${invalidAt} aborts without COMMIT`,async()=>{
 const calls=[],released=[];let reads=0;
 const client={query:async sql=>{calls.push(sql);if(sql.includes('FROM public.accounts'))return {rowCount:1,rows:[{id:user.id,role:'admin',status:'active',auth_version:0,email_verified_at:'verified'}]};if(sql.includes('FROM public.basubasa_data_subject_requests'))return {rowCount:1,rows:[{id:user.id,status:'pending'}]};return {rowCount:1,rows:[]};},release:e=>released.push(e)};
 const deps={pool:{connect:async()=>client},user,accountLocks:async()=>{},capabilityRead:async()=>++reads>=invalidAt?{outcome:'invalid'}:{outcome:'ok',account:{auth_version:0,status:'active',email_verified_at:'verified'}}};
 const action=kind==='dsr'?processDsrAdminMutation({...deps,requestId:user.id,action:'process'}):runAuthorizedAdminMutation({...deps,work:async(c,_id,revalidate)=>{await c.query('SELECT target FOR UPDATE');await revalidate();await c.query('UPDATE target');}});
 await assert.rejects(action,e=>e.status===403);assert.equal(calls.includes('COMMIT'),false);assert.equal(calls.filter(q=>q==='ROLLBACK').length,1);assert.equal(released.length,1);assert.equal(released[0].status,403);
 if(invalidAt===2)assert.equal(calls.some(q=>q.startsWith('UPDATE')),false);
});
