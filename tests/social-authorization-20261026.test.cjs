'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const {createRequire} = require('node:module');
const root = path.resolve(__dirname, '..');
const reqModule = createRequire(path.join(root, 'backend/services/accountWriterTransaction.js'));
const A='10000000-0000-4000-8000-000000000001', B='20000000-0000-4000-8000-000000000002';
const S='30000000-0000-4000-8000-000000000003';
const user={id:A,sessionId:S,authVersion:2,accountType:'normal'};
const account=()=>({account_type:'normal',auth_version:2,status:'active',email_verified_at:'2026-10-26T00:00:00Z'});
test('signed Story/Highlight branch shares receipt transaction and skips gateway on replay',()=>httpFixture(async(s,request,calls)=>{
    s.signedMode=true;
    for(const [route,body] of [['/api/stories',{mediaId:B}],['/api/highlights',{title:'Synthetic'}]]){
        const k=Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-'+require('node:crypto').randomBytes(6).toString('hex');
        const first=await request(route,'POST',body,k);assert.equal(first.status,201);
        const count=calls.filter(x=>x.sql.includes('basubasa_story_lifecycle_v1')).length;
        assert.equal((await request(route,'POST',body,k)).body.replayed,true);
        assert.equal(calls.filter(x=>x.sql.includes('basubasa_story_lifecycle_v1')).length,count);
        assert.equal(calls.at(-1).sql,'COMMIT');
    }
}));
test('signed Story creation refuses approved status without an approval timestamp (TC14)',()=>httpFixture(async(s,request,calls)=>{
    s.signedMode=true;s.storyApprovalMissing=true;
    const k=Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-'+require('node:crypto').randomBytes(6).toString('hex');
    const r=await request('/api/stories','POST',{mediaId:B},k);assert.equal(r.status,422);
    assert(!calls.some(x=>x.sql.includes('basubasa_story_lifecycle_v1')));assert.equal(calls.at(-1).sql,'ROLLBACK');
}));
test('durable create HTTP Post/Story/Highlight retries commit once and reject changed payloads',()=>httpFixture(async(s,request,calls)=>{
    for(const [route,body,changed,anonymous] of [
        ['/api/posts',{content:'Synthetic'}, {content:'Changed'},true],
        ['/api/stories',{mediaId:B,caption:'Synthetic'},{mediaId:B,caption:'Changed'},false],
        ['/api/highlights',{title:'Synthetic'},{title:'Changed'},false]]){
        s.actor={...user,accountType:anonymous?'anonymous':'normal'};s.account={account_type:s.actor.accountType};
        const k=Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-'+require('node:crypto').randomBytes(6).toString('hex');
        assert.equal((await request(route,'POST',body,k)).status,201,route);
        const count=s.postWrites+s.storyWrites,r=await request(route,'POST',body,k);
        assert.equal(r.status,200);assert.equal(r.body.replayed,true);assert.equal(s.postWrites+s.storyWrites,count);
        assert(!JSON.stringify(r.body).includes(A));assert(!JSON.stringify(r.body).includes('Synthetic'));
        assert.equal((await request(route,'POST',changed,k)).status,409);assert.equal(s.postWrites+s.storyWrites,count);
        assert.equal(calls.at(-1).sql,'ROLLBACK');
    }
}));
test('legal report HTTP preserves public intake and binds attributed reports without identity disclosure',()=>httpFixture(async(s,request,calls)=>{
    const body={targetType:'post',targetId:B,illegalityCategory:'other_illegal',explanation:'Synthetic report for isolated offline testing.'};
    let r=await request('/api/privacy/illegal-content-reports','POST',body);
    assert.equal(r.status,201);assert.equal(calls.at(-1).sql,'COMMIT');assert.equal(s.legalReports,1);
    assert(!JSON.stringify(r.body).includes(A));assert(!Object.hasOwn(r.body.report,'reporterAccountId'));
    s.actor=null;const start=calls.length;r=await request('/api/privacy/illegal-content-reports','POST',body);
    assert.equal(r.status,201);assert.equal(s.legalReports,2);
    assert(!calls.slice(start).some(q=>q.sql==='BEGIN'));
}));
test('legal report HTTP rejects revoked/expired attribution and missing insert receipts',()=>httpFixture(async(s,request,calls)=>{
    const body={targetType:'post',targetId:B,illegalityCategory:'other_illegal',explanation:'Synthetic report for isolated offline testing.'};
    s.revoked=true;assert.equal((await request('/api/privacy/illegal-content-reports','POST',body)).status,401);
    s.revoked=false;s.expire=true;s.checks=0;
    assert.equal((await request('/api/privacy/illegal-content-reports','POST',body)).status,401);
    assert.equal(s.legalReports,0);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.expire=false;s.noLegalReceipt=true;
    assert.equal((await request('/api/privacy/illegal-content-reports','POST',body)).status,500);
    assert.equal(s.legalReports,0);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.actor=null;assert.equal((await request('/api/privacy/illegal-content-reports','POST',body)).status,500);
    assert.equal((await request('/api/privacy/illegal-content-reports','POST',{...body,reporterName:{}})).status,400);
}));
function loadTransaction(capabilityRead) {
    const module={exports:{}};
    vm.runInNewContext(fs.readFileSync(reqModule.resolve('./accountWriterTransaction'),'utf8'), {module,
        require:name=>name==='./readCapability'?{signedRead:capabilityRead}:reqModule(name)});
    return module.exports;
}
async function run(options={}) {
    const calls=[],released=[],original=Object.assign(Error('synthetic failure'),{code:'42501'});
    let checks=0,work=0,connections=0;
    const tx=loadTransaction(async(client,scope)=>{checks++;assert.equal(scope.user.id,A);assert.equal(scope.operation,'account');
        if(options.invalid || (options.expire && checks===2))return {outcome:'invalid'};
        return {outcome:'ok',account:{...account(),...options.account}};
    });
    const pool={connect:async()=>{connections++;return {query:async(sql,params)=>{
        calls.push({sql,params});if(sql===options.fail || (options.permission && /FOR NO KEY UPDATE/.test(sql)))throw original;
        if(sql==='ROLLBACK'&&options.rollbackFail)throw Error('rollback lost');
        if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:options.missing?0:2,rows:options.missing?[]:[{id:A},{id:B}]};
        if(sql.includes('basubasa_lock_session_for_share'))return {rowCount:options.revoked?0:1,rows:options.revoked?[]:[{id:S}]};
        return {rowCount:1,rows:[]};
    },release:error=>released.push(error)};}};
    let value,error;
    try{value=await tx(pool,[B,A],async client=>{work++;await client.query('SYNTHETIC_WRITE');return 'done';},
        {user:options.user??user,allowRestricted:options.allowRestricted??false});}catch(e){error=e;}
    return {calls,released,original,checks,work,connections,value,error};
}
test('authorized writer locks sorted accounts then the exact session and rechecks before commit',async()=>{
    const r=await run();assert.equal(r.value,'done');assert.equal(r.checks,2);assert.equal(r.work,1);
    assert.deepEqual(Array.from(r.calls[1].params[0]),[A,B]);assert.match(r.calls[1].sql,/ORDER BY id FOR NO KEY UPDATE/);
    assert.deepEqual(Array.from(r.calls[2].params),[S,A]);assert.equal(r.calls.at(-1).sql,'COMMIT');
    assert(!r.calls.some(x=>/FROM (public\.)?sessions/.test(x.sql)));assert.deepEqual(r.released,[undefined]);
});

test('social HTTP Post reactions and notifications commit together without duplicate notices',()=>httpFixture(async(s,request,calls)=>{
    for(let i=0;i<2;i++)assert.equal((await request('/api/reactions','POST',{postId:B,reaction:'like'})).status,200);
    assert.equal(s.reaction,'like');assert.equal(s.notifications,1);
    s.notificationDeleteFail=true;
    assert.equal((await request('/api/reactions/'+B,'DELETE')).status,500);
    assert.equal(s.reaction,'like');assert.equal(s.notifications,1);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.notificationDeleteFail=false;assert.equal((await request('/api/reactions/'+B,'DELETE')).body.removed,true);
    assert.equal(s.reaction,null);assert.equal(s.notifications,0);
}));

test('social HTTP Post reactions and saves recheck visibility and owner after admission',()=>httpFixture(async(s,request,calls)=>{
    for(const mode of ['hidden','changedOwner']){
        s[mode]=true;
        for(const [url,body] of [['/api/reactions',{postId:B,reaction:'like'}],['/api/saved/'+B,undefined]]){
            const from=calls.length;assert.equal((await request(url,'POST',body)).status,404);
            const attempt=calls.slice(from);assert.equal(attempt.at(-1).sql,'ROLLBACK');
            assert(!attempt.some(q=>/^\s*(INSERT|UPDATE|DELETE)/.test(q.sql)));
        }
        s[mode]=false;
    }
    assert.equal(s.reaction,null);assert.equal(s.saved,false);
}));

test('social HTTP saves are idempotent and cannot commit with expired or revoked session',()=>httpFixture(async(s,request)=>{
    assert.equal((await request('/api/saved/'+B)).body.alreadySaved,false);
    assert.equal((await request('/api/saved/'+B)).body.alreadySaved,true);
    s.revoked=true;assert.equal((await request('/api/saved/'+B,'DELETE')).status,401);assert.equal(s.saved,true);
    s.revoked=false;s.expire=true;s.checks=0;
    assert.equal((await request('/api/saved/'+B,'DELETE')).status,401);assert.equal(s.saved,true);
    s.expire=false;assert.equal((await request('/api/saved/'+B,'DELETE')).body.removed,true);assert.equal(s.saved,false);
}));

test('social HTTP signed comment deletion preserves gateway denial and uncertain-transaction disposal',()=>httpFixture(async(s,request,calls,releases)=>{
    s.commentDenied=true;assert.equal((await request('/api/comments/'+B,'DELETE')).status,404);
    assert.equal(calls.at(-1).sql,'ROLLBACK');assert.equal(s.commentDeleted,false);
    s.commentDenied=false;s.fail='COMMIT';let from=calls.length;
    assert.equal((await request('/api/comments/'+B,'DELETE')).status,500);
    assert(!calls.slice(from).some(q=>q.sql==='ROLLBACK'));assert(releases.at(-1) instanceof Error);
    s.fail='BEGIN';from=calls.length;assert.equal((await request('/api/comments/'+B,'DELETE')).status,500);
    assert.deepEqual(calls.slice(from).map(q=>q.sql),['BEGIN']);
    s.fail=undefined;assert.equal((await request('/api/comments/'+B,'DELETE')).body.deleted,true);
    assert.equal(s.commentDeleted,true);assert.equal(calls.at(-1).sql,'COMMIT');
    assert(!calls.some(q=>/DELETE FROM comments|UPDATE comments/.test(q.sql)));
}));

test('social HTTP Story views and Highlight attachment retain media locks and enforce wall-clock expiry',()=>httpFixture(async(s,request,calls)=>{
    s.storyOwner=B;assert.equal((await request('/api/stories/'+B+'/view')).status,200);
    assert(calls.some(q=>q.sql.includes('FOR SHARE OF s,m')));
    assert(calls.some(q=>/INSERT INTO public.story_views/.test(q.sql)&&q.sql.includes('clock_timestamp()')));
    s.storyExpired=true;const writes=s.storyWrites;
    assert.equal((await request('/api/stories/'+B+'/view')).status,503);
    assert.equal(s.storyWrites,writes);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.storyExpired=false;s.storyUnavailable=true;s.storyOwner=A;const before=calls.length;
    assert.equal((await request('/api/highlights/'+B+'/items','POST',{storyId:B})).status,404);
    assert(!calls.slice(before).some(q=>/INSERT INTO public.story_highlight_items/.test(q.sql)));
}));

test('account lifecycle HTTP changes authorize before intentional self-revocation and commit both effects',()=>httpFixture(async(s,request,calls,releases)=>{
    for(const name of ['request-deletion','deactivate-account','change-password']){
        s.accountChanged=false;s.sessionsDeleted=false;const before=calls.length,checks=s.checks;
        const r=await request('/api/auth/'+name,'POST',{currentPassword:'synthetic-current',newPassword:'synthetic-new-password'});
        assert.equal(r.status,200);assert.equal(r.body.reauthenticationRequired,true);
        assert.equal(s.accountChanged,true);assert.equal(s.sessionsDeleted,true);assert.equal(s.checks-checks,2);
        const q=calls.slice(before);assert.equal(q.at(-1).sql,'COMMIT');assert.equal(releases.at(-1),undefined);
        assert(q.findIndex(x=>/basubasa_lock_session_for_share/.test(x.sql))<q.findIndex(x=>/UPDATE accounts/.test(x.sql)));
    }
}));

test('account lifecycle HTTP stale sessions and suppressed state or revocation writes never commit',()=>httpFixture(async(s,request,calls)=>{
    for(const flag of ['revoked','expire','noAccountReceipt','noRevokeReceipt']){
        s[flag]=true;s.checks=0;
        for(const name of ['request-deletion','deactivate-account','change-password']){
            const r=await request('/api/auth/'+name,'POST',{currentPassword:'synthetic-current',newPassword:'synthetic-new-password'});
            assert(r.status>=400);assert.equal(s.accountChanged,false);assert.equal(s.sessionsDeleted,false);
            assert.equal(calls.at(-1).sql,'ROLLBACK');
        }
        s[flag]=false;
    }
}));

test('account lifecycle HTTP uncertain COMMIT and failed BEGIN discard without retry',()=>httpFixture(async(s,request,calls,releases)=>{
    for(const fail of ['BEGIN','COMMIT'])for(const name of ['request-deletion','deactivate-account','change-password']){
        s.fail=fail;const before=calls.length;
        assert.equal((await request('/api/auth/'+name,'POST',{currentPassword:'synthetic-current',newPassword:'synthetic-new-password'})).status,500);
        const q=calls.slice(before);assert.equal(q.filter(x=>x.sql===fail).length,1);
        assert(!q.some(x=>x.sql==='ROLLBACK'));assert(releases.at(-1) instanceof Error);
    }
}));

test('privacy HTTP request quota, account binding and consent receipts share session transactions',()=>httpFixture(async(s,request,calls)=>{
    s.dsrRequests=2;
    assert.equal((await request('/api/privacy/data-requests','POST',{requestType:'access'})).status,201);
    assert.equal(s.dsrRequests,3);
    assert.equal((await request('/api/privacy/data-requests','POST',{requestType:'erasure'})).status,429);assert.equal(s.dsrRequests,3);
    s.revoked=true;assert.equal((await request('/api/privacy/consents','POST',{purpose:'analytics',action:'withdrawn',version:'v1'})).status,401);
    assert.equal(s.consents,0);s.revoked=false;
    assert.equal((await request('/api/privacy/consents','POST',{purpose:'analytics',action:'withdrawn',version:'v1'})).status,200);
    assert.equal(s.consents,1);assert.equal(calls.at(-1).sql,'COMMIT');
}));
test('malformed actor or missing session cannot acquire a connection',async()=>{
    for(const change of [{sessionId:null},{authVersion:-1},{accountType:'admin'},{id:B}]){
        const candidate={...user,...change};if(change.id)candidate.id='40000000-0000-4000-8000-000000000004';
        const r=await run({user:candidate});assert.equal(r.error.code,'SOCIAL_AUTHORIZATION_DENIED');assert.equal(r.connections,0);
    }
});
test('deleted account, revoked session and signed lifecycle denial fail before work',async()=>{
    for(const options of [{missing:true},{revoked:true},{invalid:true}]){const r=await run(options);
        assert.equal(r.error.code,'SOCIAL_AUTHORIZATION_DENIED');assert.equal(r.work,0);
        assert.equal(r.calls.at(-1).sql,'ROLLBACK');assert.deepEqual(r.released,[undefined]);}
});
test('suspension, auth-version changes, identity changes and unverified email are rejected',async()=>{
    for(const changed of [{status:'suspended'},{status:'restricted'},{auth_version:3},{account_type:'anonymous'},{email_verified_at:null}]){
        const r=await run({account:changed});assert.equal(r.error.code,'SOCIAL_AUTHORIZATION_DENIED');assert.equal(r.work,0);
    }
    assert.equal((await run({account:{status:'restricted'},allowRestricted:true})).value,'done');
});
test('final wall-clock expiry rolls back the work instead of committing stale authorization',async()=>{
    const r=await run({expire:true});assert.equal(r.work,1);assert.equal(r.checks,2);
    assert.equal(r.error.code,'SOCIAL_AUTHORIZATION_DENIED');assert.equal(r.calls.at(-1).sql,'ROLLBACK');
    assert(!r.calls.some(x=>x.sql==='COMMIT'));
});
test('missing row-lock privilege propagates 42501 with no broad fallback',async()=>{
    const r=await run({permission:true});assert.equal(r.error,r.original);assert.equal(r.work,0);
    assert.equal(r.calls.length,3);assert.equal(r.calls.at(-1).sql,'ROLLBACK');
});
test('authorized transaction preserves original failures, discards uncertainty and never retries',async()=>{
    for(const fail of ['BEGIN','COMMIT']){const r=await run({fail});assert.equal(r.error,r.original);
        assert.equal(r.connections,1);assert.deepEqual(r.released,[r.original]);assert(!r.calls.some(x=>x.sql==='ROLLBACK'));}
    const r=await run({fail:'SYNTHETIC_WRITE',rollbackFail:true});assert.equal(r.error,r.original);
    assert.equal(r.released.length,1);assert.match(r.released[0].message,/rollback lost/);
    assert.equal(r.calls.filter(x=>x.sql==='ROLLBACK').length,1);
});

// Actual Express route execution; synthetic SQL responses and signed-capability
// results only. No PostgreSQL, real JWT, provider, email or storage operations.
async function httpFixture(work) {
    const express=reqModule('express'),http=require('node:http');
    const calls=[],releases=[];
    const state={follows:false,pending:false,blocked:false,notifications:0,private:false,actor:user,checks:0,profileChanged:false,readCount:0,storyWrites:0,postWrites:0,reaction:null,saved:false,commentDeleted:false,accountChanged:false,sessionsDeleted:false,dsrRequests:0,consents:0,legalReports:0,receipts:{}};
    const tx=loadTransaction(async()=>{state.checks++;return state.expire&&state.checks%2===0?{outcome:'invalid'}:
        {outcome:'ok',account:{...account(),...state.account}};});
    const pool={async query(sql,params){
        if(/INSERT INTO public.basubasa_illegal_content_reports/.test(sql)){
            assert.equal(params[0],null);calls.push({sql,params});
            if(state.noLegalReceipt)return {rowCount:0,rows:[]};state.legalReports++;
            return {rowCount:1,rows:[{id:B,status:params[8],created_at:'synthetic'}]};
        }
        if(/FROM public.stories s/.test(sql))return {rowCount:1,rows:[{id:B,account_id:state.storyOwner??A}]};
        assert.equal(sql,'SELECT account_id FROM posts WHERE id = $1');assert.equal(params[0],B);
        calls.push({sql,params,discovery:true});return {rowCount:1,rows:[{account_id:B}]};},async connect(){
        let staged;
        return {async query(sql,params){calls.push({sql,params});
            if(sql===state.fail)throw Error('synthetic '+sql+' failure');
            if(sql==='BEGIN'){staged={...state,receipts:structuredClone(state.receipts)};return {rowCount:0,rows:[]};}
            if(sql==='COMMIT'){for(const k of ['follows','pending','blocked','notifications','profileChanged','readCount','storyWrites','postWrites','reaction','saved','commentDeleted','accountChanged','sessionsDeleted','dsrRequests','consents','legalReports','receipts'])state[k]=staged[k];return {rowCount:0,rows:[]};}
            if(sql==='ROLLBACK')return {rowCount:0,rows:[]};
            const result=(count,rows=[])=>({rowCount:count,rows});
            if(sql.startsWith('INSERT INTO public.basubasa_create_requests')){const key=params[0]+':'+params[1];if(staged.receipts[key])return result(0);staged.receipts[key]={operation:params[2],payload_hash:params[3],result_id:null,valid:true};return result(1,[{}]);}
            if(sql.startsWith('SELECT operation'))return result(1,[staged.receipts[params[0]+':'+params[1]]]);
            if(sql.startsWith('UPDATE public.basubasa_create_requests')){staged.receipts[params[0]+':'+params[1]].result_id=params[2];return result(1,[{result_id:params[2]}]);}
            // TC14 (stories.js:56): signed Story creation needs an approved status AND an approval timestamp.
            if(sql.startsWith('SELECT media_type,public_delivery_status'))return result(1,[{media_type:'image',public_delivery_status:'approved',public_delivery_approved_at:state.storyApprovalMissing?null:new Date('2026-10-26T00:00:00Z')}]);
            if(sql.includes('basubasa_story_lifecycle_v1')){
                assert(Object.keys(staged.receipts).length>0);staged.storyWrites++;
                const op=JSON.parse(params[2])[1];assert(['story_create','highlight_create'].includes(op));
                return result(1,[{result:{status:201,body:{success:true,[op==='story_create'?'story':'highlight']:{id:B}}}}]);
            }
            if(/FOR NO KEY UPDATE/.test(sql) && !/SELECT p\.anonymous_alias_id/.test(sql))return result(2,[{id:A},{id:B}]);
            if(/basubasa_lock_session_for_share/.test(sql))return state.revoked?result(0):result(1,[{id:S}]);
            if(/SELECT password_hash, status/.test(sql))return result(1,[{password_hash:'synthetic-hash',status:'active'}]);
            if(/UPDATE accounts/.test(sql)){assert.equal(params[0],A);staged.accountChanged=true;return result(state.noAccountReceipt?0:1);}
            if(/DELETE FROM sessions/.test(sql)){assert.equal(params[0],A);staged.sessionsDeleted=true;return result(state.noRevokeReceipt?0:1);}
            if(/SELECT COUNT/.test(sql)&&sql.includes('basubasa_data_subject_requests'))return result(1,[{n:staged.dsrRequests}]);
            if(/INSERT INTO public.basubasa_data_subject_requests/.test(sql)){assert.equal(params[0],A);staged.dsrRequests++;
                return result(1,[{id:B,request_type:params[1],status:'pending'}]);}
            if(/INSERT INTO public.basubasa_consent_records/.test(sql)){assert.equal(params[0],A);assert.equal(params[4],'127.0.0.1');staged.consents++;return result(1);}
            if(/INSERT INTO public.basubasa_illegal_content_reports/.test(sql)){
                assert.equal(params[0],A);if(state.noLegalReceipt)return result(0);
                staged.legalReports++;return result(1,[{id:B,status:params[8],created_at:'synthetic'}]);
            }
            if(/SELECT np.is_private/.test(sql))return state.targetGone?result(0):result(1,[{is_private:state.private}]);
            if(/SELECT id, account_type FROM accounts/.test(sql))return result(1,[{id:B,account_type:'normal'}]);
            if(/SELECT 1 FROM accounts/.test(sql))return state.targetGone?result(0):result(1,[{}]);
            if(/SELECT 1\s+FROM blocks/.test(sql))return result(staged.blocked?1:0);
            if(/SELECT 1 FROM follow_requests/.test(sql))return result(staged.pending?1:0);
            if(/SELECT 1 FROM follows/.test(sql))return result(staged.follows?1:0);
            if(/INSERT INTO follows/.test(sql)){const added=!staged.follows;staged.follows=true;return result(added?1:0);}
            if(/INSERT INTO follow_requests/.test(sql)){staged.pending=true;return result(1);}
            if(/INSERT INTO blocks/.test(sql)){const added=!staged.blocked;staged.blocked=true;return result(added?1:0);}
            if(/INSERT INTO notifications/.test(sql)){if(state.notificationFail)throw Error('synthetic notification failure');staged.notifications++;return result(1);}
            if(/DELETE FROM follow_requests/.test(sql)){const removed=staged.pending;staged.pending=false;return result(removed?1:0);}
            if(/DELETE FROM follows/.test(sql)){const removed=staged.follows;staged.follows=false;return result(removed?1:0);}
            if(/DELETE FROM blocks/.test(sql)){const removed=staged.blocked;staged.blocked=false;return result(removed?1:0);}
            if(/FROM media_assets/.test(sql)){
                assert.match(sql,/FOR SHARE/);assert.equal(params[1],A);
                return state.mediaUnavailable?result(0):result(1,[{id:B,storage_provider:'r2',object_key:'avatars/'+B+'.webp'}]);
            }
            if(/UPDATE normal_profiles/.test(sql)){
                assert.equal(params.at(-1),A);staged.profileChanged=true;
                return result(1,[{account_id:A,username:'synthetic',display_name:'Changed',avatar_url:null}]);
            }
            if(/UPDATE notifications/.test(sql)){
                assert.match(sql,/recipient_account_id = \$/);assert.equal(params.at(-1),A);
                if(state.notificationNotOwned)return result(0);staged.readCount++;return result(1,[{id:B}]);
            }
            if(/SELECT id FROM public.accounts/.test(sql))return result(1,[{id:A}]);
            if(/SELECT COUNT/.test(sql))return result(1,[{n:0}]);
            if(/SELECT id FROM public.story_highlights/.test(sql))return result(1,[{id:B}]);
            if(/FROM public.media_assets/.test(sql)){
                assert.match(sql,/FOR UPDATE/);return result(1,[{id:B}]);
            }
            if(/FOR SHARE OF s,m/.test(sql)&&state.storyUnavailable)return result(0);
            if(/FROM public.stories s/.test(sql))return result(1,[{id:B,account_id:state.storyOwner??A}]);
            if(/SELECT 1 FROM public.stories/.test(sql))return result(state.storyExpired?0:1,[{}]);
            if(/SELECT slot FROM generate_series/.test(sql))return result(1,[{slot:0}]);
            if(/(?:INSERT INTO|UPDATE|DELETE FROM) public.story_|(?:INSERT INTO|UPDATE) public.stories/.test(sql)){
                staged.storyWrites++;return result(1,[{id:B,account_id:A,media_id:B,story_id:B,position:0,title:'Synthetic',caption:'Synthetic'}]);
            }
            if(/SELECT p\.anonymous_alias_id/.test(sql))return result(1,[{anonymous_alias_id:S,media_id:state.attachedMedia??null,content:"Synthetic",account_id:A}]);
            if(/SELECT is_private FROM normal_profiles/.test(sql))return result(0);
            if(/INSERT INTO posts/.test(sql)){staged.postWrites++;return result(1,[{id:params[0],content:params[3],media_id:null,media_url:null}]);}
            if(/UPDATE posts/.test(sql)){staged.postWrites++;return result(1,[{id:B,content:'Edited',media_id:null,media_url:null}]);}
            if(/FROM posts(?: p)?\s/.test(sql))return result(1,[{id:B,account_id:state.changedOwner?S:B,anonymous_alias_id:null,identity_mode:'normal'}]);
            if(/FROM reactions/.test(sql)&&/SELECT/.test(sql))return result(staged.reaction?1:0,staged.reaction?[{reaction:staged.reaction}]:[]);
            if(/INSERT INTO reactions/.test(sql)){staged.reaction=params[2];return result(1,[{post_id:B,reaction:params[2],created_at:'synthetic'}]);}
            if(/DELETE FROM reactions/.test(sql)){const existed=staged.reaction!==null;staged.reaction=null;return result(existed?1:0);}
            if(/DELETE FROM notifications/.test(sql)){if(state.notificationDeleteFail)throw Error('synthetic delete failure');staged.notifications=0;return result(1);}
            if(/INSERT INTO saved_posts/.test(sql)){const added=!staged.saved;staged.saved=true;return result(added?1:0);}
            if(/DELETE FROM saved_posts/.test(sql)){const existed=staged.saved;staged.saved=false;return result(existed?1:0);}
            if(/basubasa_comment_delete_v2/.test(sql)){assert.deepEqual(Array.from(params).slice(0,4),[B,A,S,2]);
                staged.commentDeleted=!state.commentDenied;return result(1,[{deleted:!state.commentDenied}]);}
            throw Error('Unhandled synthetic SQL');
        },release:error=>releases.push(error)};
    }};
    const app=express();app.set('trust proxy', true);app.use(express.json({limit:'8kb'}));
    const storyEnv={BASUBASA_STORIES_ENABLED:'1',BASUBASA_HIGHLIGHTS_ENABLED:'1'};
    const loadedAccess={};
    const access=dep=>{
        if(loadedAccess[dep])return loadedAccess[dep];
        const module={exports:{}};
        vm.runInNewContext(fs.readFileSync(path.join(root,'backend/services',dep.split('/').at(-1)+'.js'),'utf8'),
            {module,process:{env:storyEnv},require:name=>{assert.equal(name,'../db');return pool;}});
        return loadedAccess[dep]=module.exports;
    };
    for(const name of ['follows','blocks','profiles','notifications','stories','highlights','posts','reactions','saved','comments','auth','privacy']){
        const filename=path.join(root,'backend/routes/'+name+'.js'),local=createRequire(filename),module={exports:{}};
        vm.runInNewContext(fs.readFileSync(filename,'utf8'),{module,Buffer,process:{env:storyEnv},require(dep){
            if(dep==='express')return express;if(dep==='../db')return pool;
            if(dep==='crypto')return require('node:crypto');
            if(dep==='bcrypt')return {compare:async text=>text==='synthetic-current',hash:async()=> 'synthetic-new-hash'};
            if(dep==='jsonwebtoken')return new Proxy({},{get(){throw Error('JWT not used by this synthetic fixture');}});
            if(dep==='../services/sessionHandlers')return new Proxy({},{get:()=>()=>{throw Error('Unchanged session handlers must not execute');}});
            if(['../services/email','../services/emailOutbox','../services/signupChallenge'].includes(dep))return {};
            if(['../services/commentV2AccountScopedGate','../services/accessTokenPolicy','../services/adminMutationAuthorization','../services/rightsReviewTransaction'].includes(dep))return local(dep);
            if(dep==='../services/accountWriterTransaction')return tx;
            if(dep==='../services/createRequestTransaction'){const m={exports:{}};vm.runInNewContext(fs.readFileSync(local.resolve(dep),'utf8'),{module:m,require:n=>n==='./accountWriterTransaction'?tx:local(n)});return m.exports;}
            if(dep==='../services/readCapability')return {signedRead:async(client,scope)=>{assert.equal(scope.operation,'visibility');assert.equal(scope.user.id,A);
                assert.equal(scope.postId,B);assert.equal(scope.purpose,'interact');assert.notEqual(client,pool);
                assert(calls.some(q=>q.sql.includes('FOR NO KEY UPDATE')));return {outcome:'ok',decision:state.hidden?'hidden':'allow'};}};
            if(dep==='../services/commentMutationProof')return {signedMutation:(actor,op,id,content)=>{assert.equal(actor.id,A);assert.equal(op,'delete');assert.equal(id,B);assert.equal(content,'');return {expiresAt:999,signature:'synthetic'};}};
            if(dep==='../services/identitySchemaReadiness')return local(dep);
            if(dep==='../services/createComment')return ()=>{throw Error('Unchanged V1 creation must not execute in this fixture');};
            if(['../services/storyAccess','../services/highlightAccess'].includes(dep))return access(dep);
            if(dep==='../services/storyLifecycleWriter'){
                const m={exports:{}};vm.runInNewContext(fs.readFileSync(local.resolve(dep),'utf8'),{module:m,Buffer,process:{env:{BASUBASA_STORY_LIFECYCLE_KEY_HEX:'11'.repeat(32)}},require:n=>local(n)});
                return {...m.exports,isEnabled:()=>state.signedMode===true}; // test-only; source latch is unchanged
            }
            if(dep==='../services/anonymousAlias')return {getOrCreateAnonymousAlias:async(client,actor,context)=>{
                assert.equal(actor,A);assert(context);return {id:S,publicAlias:'anon_1234abcd'};}};
            if(['../services/r2Storage','../services/privateR2Range','../services/verifiedStoryMedia'].includes(dep))return {};
            if(dep==='../services/safeErrorLog')return {logError(){}};
            if(dep==='../middleware/auth'||dep==='../middleware/optionalAuth')return (req,res,next)=>{req.user=state.actor;next();};
            if(dep==='../middleware/privatePostVisibility')return Object.fromEntries(['fromParam','fromBody','fromReadableParam','fromReadableBody','fromWritableParam'].map(k=>[k,(req,res,next)=>next()]));
            if(dep.startsWith('../middleware/'))return (req,res,next)=>next();
            if(['../services/postIdentity','../services/contentBlockPolicy','../services/mediaPublicUrl',
                '../services/mediaPlaybackReference','../services/reelReadPolicy','../services/postOptions',
                '../services/publicFailure','../services/feedRanking'].includes(dep))return local(dep);
            throw Error('Unexpected dependency '+dep);
        }});
        app.use('/api/'+name,module.exports);
    }
    const socketPath = process.platform === 'win32'
        ? `\\\\.\\pipe\\basubasa-soc-${require('node:crypto').randomUUID()}`
        : `/tmp/basubasa-soc-${require('node:crypto').randomUUID()}.sock`;
    const server=http.createServer(app);await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve);});
    const request=(url,method='POST',body,key)=>new Promise((resolve,reject)=>{
        const bytes=body===undefined?'':JSON.stringify(body);
        const req=http.request({socketPath,path:url,method,agent:false,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(bytes),'X-Forwarded-For':'127.0.0.1','Idempotency-Key':key??(Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-'+require('node:crypto').randomBytes(6).toString('hex'))}},res=>{
            let text='';res.setEncoding('utf8');res.on('data',x=>text+=x);res.on('end',()=>{try{resolve({status:res.statusCode,body:JSON.parse(text)});}catch{reject(Error(`Synthetic HTTP response was not JSON (${res.statusCode}): ${text}`));}});
        });req.on('error',reject);req.setTimeout(3000,()=>req.destroy(Error('fixture timeout')));req.end(bytes);
    });
    try{await work(state,request,calls,releases);}finally{await new Promise(resolve=>server.close(resolve));}
}
test('social HTTP follow retry and private request produce no duplicate notifications',()=>httpFixture(async(s,request,calls,releases)=>{
    for(let i=0;i<2;i++)assert.equal((await request('/api/follows/'+B)).status,200);
    assert.equal(s.notifications,1);assert.equal(s.follows,true);assert.equal(releases.length,2);
    s.follows=false;s.private=true;assert.equal((await request('/api/follows/'+B)).body.requested,true);
    assert.equal(s.pending,true);assert.equal(s.notifications,1);
    assert.equal((await request('/api/follows/'+B,'DELETE')).body.removed,true);assert.equal(s.pending,false);
}));
test('social HTTP block atomically removes both follow and pending request; unblock is owned',()=>httpFixture(async(s,request)=>{
    s.follows=true;s.pending=true;
    assert.equal((await request('/api/blocks','POST',{accountId:B})).body.blocked,true);
    assert.equal(s.blocked,true);assert.equal(s.follows,false);assert.equal(s.pending,false);
    assert.equal((await request('/api/follows/'+B)).status,403);
    assert.equal((await request('/api/blocks','DELETE',{accountId:B})).body.removed,true);assert.equal(s.blocked,false);
}));
test('social HTTP accept/reject bind the recipient and suppress duplicate notification',()=>httpFixture(async(s,request)=>{
    s.pending=true;assert.equal((await request('/api/follows/requests/'+B+'/accept')).status,200);
    assert.equal(s.notifications,1);assert.equal(s.pending,false);
    assert.equal((await request('/api/follows/requests/'+B+'/accept')).status,404);assert.equal(s.notifications,1);
    s.pending=true;assert.equal((await request('/api/follows/requests/'+B,'DELETE')).body.removed,true);assert.equal(s.pending,false);
}));
test('social HTTP revoked/expired sessions and changed account status cannot commit writes',()=>httpFixture(async(s,request,calls)=>{
    s.revoked=true;assert.equal((await request('/api/follows/'+B)).status,401);assert.equal(s.follows,false);
    s.revoked=false;s.expire=true;s.checks=0;assert.equal((await request('/api/follows/'+B)).status,401);
    assert.equal(s.follows,false);assert.equal(s.notifications,0);
    s.expire=false;s.account={status:'suspended'};assert.equal((await request('/api/blocks','POST',{accountId:B})).status,401);
    assert.equal(s.blocked,false);assert(!calls.some(x=>x.sql==='COMMIT'));
}));
test('social HTTP notification failure and uncertain commit return failures without replay',()=>httpFixture(async(s,request,calls,releases)=>{
    s.notificationFail=true;assert.equal((await request('/api/follows/'+B)).status,500);
    assert.equal(s.follows,false);assert.equal(s.notifications,0);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.notificationFail=false;s.fail='COMMIT';const before=calls.length;
    assert.equal((await request('/api/follows/'+B)).status,500);const attempt=calls.slice(before);
    assert.equal(attempt.filter(x=>x.sql==='COMMIT').length,1);assert(!attempt.some(x=>x.sql==='ROLLBACK'));
    assert.match(releases.at(-1).message,/COMMIT/);
}));
test('social HTTP profile changes and avatar validation share the session transaction',()=>httpFixture(async(s,request,calls)=>{
    const changed=await request('/api/profiles/me','PATCH',{displayName:'Changed',avatarMediaId:B});
    assert.equal(changed.status,200);assert.equal(s.profileChanged,true);
    const lock=calls.findIndex(x=>x.sql.includes('basubasa_lock_session_for_share'));
    const media=calls.findIndex(x=>x.sql.includes('FROM media_assets'));
    const update=calls.findIndex(x=>x.sql.includes('UPDATE normal_profiles'));
    assert(lock<media&&media<update);assert.equal(calls.at(-1).sql,'COMMIT');
    s.mediaUnavailable=true;s.profileChanged=false;
    assert.equal((await request('/api/profiles/me','PATCH',{avatarMediaId:B})).status,400);
    assert.equal(s.profileChanged,false);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.mediaUnavailable=false;s.expire=true;s.checks=0;
    assert.equal((await request('/api/profiles/me','PATCH',{bio:'synthetic'})).status,401);
    assert.equal(s.profileChanged,false);assert.equal(calls.at(-1).sql,'ROLLBACK');
}));
test('social HTTP notification updates retain recipient binding and reject stale sessions',()=>httpFixture(async(s,request,calls)=>{
    assert.equal((await request('/api/notifications/'+B+'/read','PATCH')).status,200);
    assert.equal((await request('/api/notifications/read-all','PATCH')).status,200);assert.equal(s.readCount,2);
    s.notificationNotOwned=true;assert.equal((await request('/api/notifications/'+B+'/read','PATCH')).status,404);assert.equal(s.readCount,2);
    s.notificationNotOwned=false;s.expire=true;s.checks=0;
    assert.equal((await request('/api/notifications/read-all','PATCH')).status,401);assert.equal(s.readCount,2);
    assert.equal(calls.at(-1).sql,'ROLLBACK');
}));
const storyMutations=[['/api/stories','POST',{mediaId:B}],['/api/stories/'+B,'DELETE'],
    ['/api/highlights','POST',{title:'Synthetic'}],['/api/highlights/'+B,'PATCH',{title:'Updated'}],
    ['/api/highlights/'+B+'/items','POST',{storyId:B}],['/api/highlights/'+B+'/items/'+B,'DELETE'],['/api/highlights/'+B,'DELETE']];
test('social HTTP Story/Highlight writers all share account-session transaction ownership',()=>httpFixture(async(s,request,calls,releases)=>{
    for(const [url,method,body] of storyMutations){const before=calls.length,releaseCount=releases.length;
        const r=await request(url,method,body);assert([200,201].includes(r.status),url+' '+JSON.stringify(r.body));
        const tx=calls.slice(before);assert.equal(tx[0].sql,'BEGIN');assert.match(tx[1].sql,/FOR NO KEY UPDATE/);
        assert.match(tx[2].sql,/basubasa_lock_session_for_share/);assert.equal(tx.at(-1).sql,'COMMIT');assert.equal(releases.length,releaseCount+1);
    }
    assert(s.storyWrites>=7);
}));
test('social HTTP every Story/Highlight writer rejects a revoked session before mutation',()=>httpFixture(async(s,request,calls)=>{
    s.revoked=true;
    for(const [url,method,body] of storyMutations){const before=calls.length;
        const r=await request(url,method,body);assert(r.status>=400,url);
        const tx=calls.slice(before);assert.equal(tx.at(-1).sql,'ROLLBACK');assert(!tx.some(x=>/^\s*(INSERT|UPDATE|DELETE)/.test(x.sql)));
    }
    assert.equal(s.storyWrites,0);
}));
test('social HTTP Story expiry recheck rolls back and uncertain Highlight COMMIT never replays',()=>httpFixture(async(s,request,calls,releases)=>{
    s.expire=true;s.checks=0;assert.equal((await request('/api/stories','POST',{mediaId:B})).status,401);
    assert.equal(s.storyWrites,0);assert.equal(calls.at(-1).sql,'ROLLBACK');
    s.expire=false;s.fail='COMMIT';const before=calls.length;
    assert.equal((await request('/api/highlights','POST',{title:'Synthetic'})).status,503);
    const tx=calls.slice(before);assert.equal(tx.filter(x=>x.sql==='COMMIT').length,1);assert(!tx.some(x=>x.sql==='ROLLBACK'));
    assert.match(releases.at(-1).message,/COMMIT/);
}));
test('social HTTP anonymous Post create/edit/delete retain alias and session transaction boundaries',()=>httpFixture(async(s,request,calls)=>{
    s.actor={...user,accountType:'anonymous'};s.account={account_type:'anonymous'};
    const created=await request('/api/posts','POST',{content:'Synthetic'});assert.equal(created.status,201);
    assert.deepEqual(created.body.post.author,{type:'anonymous',alias:'anon_1234abcd'});assert(!JSON.stringify(created.body).includes(A));
    const edited=await request('/api/posts/'+B,'PATCH',{content:'Edited'});assert.equal(edited.status,200);
    assert.equal((await request('/api/posts/'+B,'DELETE')).status,200);assert.equal(s.postWrites,3);
    assert.equal(calls.filter(x=>x.sql==='COMMIT').length,3);
}));
test('social HTTP Post gates and anonymous attachment provenance remain fail closed',()=>httpFixture(async(s,request,calls)=>{
    assert.equal((await request('/api/posts','POST',{content:'Synthetic'})).status,503);assert.equal(calls.length,0);
    s.actor={...user,accountType:'anonymous'};s.account={account_type:'anonymous'};s.attachedMedia=B;
    const r=await request('/api/posts/'+B,'PATCH',{mediaId:null});assert.equal(r.status,409);assert.equal(s.postWrites,0);
    assert.equal(calls.at(-1).sql,'ROLLBACK');
    assert.equal((await request('/api/posts/'+B,'PATCH',{postingMode:'normal'})).status,400);
}));
test('social HTTP Post final expiry rolls back, and uncertain creation COMMIT is not replayed',()=>httpFixture(async(s,request,calls,releases)=>{
    s.actor={...user,accountType:'anonymous'};s.account={account_type:'anonymous'};s.expire=true;
    assert.equal((await request('/api/posts','POST',{content:'Synthetic'})).status,401);assert.equal(s.postWrites,0);
    s.expire=false;s.fail='COMMIT';const before=calls.length;
    assert.equal((await request('/api/posts','POST',{content:'Synthetic'})).status,500);
    const tx=calls.slice(before);assert.equal(tx.filter(x=>x.sql==='COMMIT').length,1);assert(!tx.some(x=>x.sql==='ROLLBACK'));
    assert.match(releases.at(-1).message,/COMMIT/);
}));
