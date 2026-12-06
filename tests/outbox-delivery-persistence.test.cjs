'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../backend/scripts/emailOutboxWorker.js'),'utf8');
function fixture({deliveryError,markError,rowCount=1,attempts=0,suppressed=false,suppressionError}={}){
    const marks=[],classified=[];let sends=0;
    const row={id:'synthetic-job',kind:'email-change-notice',recipient:'synthetic@example.invalid',attempts};
    const pool={async connect(){return {async query(sql){return /SELECT \*/.test(sql)?{rowCount:1,rows:[row]}:{rowCount:1};},release(){}};},
        async query(_sql,values){marks.push(values[1]);if(markError)throw markError;return {rowCount};}};
    const module={exports:{}};
    function mockRequire(name){
        if(name==='dotenv')return {config(){}};
        if(name==='../db')return pool;
        if(name==='../services/emailOutbox')return {queueEnabled:()=>false,decrypt:()=>({}),tokenHash(){assert.fail('Unexpected token use');}};
        if(name==='../services/email')return {compose:()=>({synthetic:true})};
        if(name==='../services/emailTransport')return {
            async deliver(){sends++;if(deliveryError)throw deliveryError;return {provider:'synthetic',id:'synthetic-receipt'};},
            isDefiniteThrottle(error){classified.push(error);return error.status===429;}};
        if(name==='../services/emailSuppression')return {async isSuppressed(){if(suppressionError)throw suppressionError;return suppressed;}};
        throw Error('Unapproved dependency');
    }
    mockRequire.main={};
    vm.runInNewContext(source,{module,exports:module.exports,require:mockRequire,
        process:{env:{BASUBASA_EMAIL_SUPPRESSION_ENABLED:'1'}},console});
    return {one:module.exports.one,marks,classified,sends:()=>sends};
}
test('accepted delivery records sent exactly once',async()=>{
    const f=fixture();assert.equal(await f.one(),true);assert.deepEqual(f.marks,['sent']);assert.equal(f.sends(),1);
});
for(const status of [429,503])test(`post-send persistence failure ${status} cannot enter provider retry classification`,async()=>{
    const error=Object.assign(Error('synthetic persistence failure'),{status});const f=fixture({markError:error});
    await assert.rejects(f.one(),actual=>actual===error);assert.deepEqual(f.marks,['sent']);
    assert.deepEqual(f.classified,[]);assert.equal(f.sends(),1);
});
for(const rowCount of [0,2])test(`unconfirmed sent update (${rowCount} rows) fails without retry`,async()=>{
    const f=fixture({rowCount});await assert.rejects(f.one(),error=>error.code==='OUTBOX_STATE_UPDATE_UNCONFIRMED');
    assert.deepEqual(f.marks,['sent']);assert.deepEqual(f.classified,[]);assert.equal(f.sends(),1);
});
test('actual definite throttle still queues within the existing retry budget',async()=>{
    const f=fixture({deliveryError:{status:429}});assert.equal(await f.one(),true);assert.deepEqual(f.marks,['queued']);
});
test('exhausted throttle budget records uncertainty instead of another retry',async()=>{
    const f=fixture({deliveryError:{status:429},attempts:4});assert.equal(await f.one(),true);assert.deepEqual(f.marks,['uncertain']);
});
test('unknown delivery failure records uncertainty',async()=>{
    const f=fixture({deliveryError:Error('synthetic timeout')});assert.equal(await f.one(),true);assert.deepEqual(f.marks,['uncertain']);
});
test('failed uncertainty persistence propagates without a second transition',async()=>{
    const error=Error('synthetic database failure');const f=fixture({deliveryError:Error('synthetic timeout'),markError:error});
    await assert.rejects(f.one(),actual=>actual===error);assert.deepEqual(f.marks,['uncertain']);
});
test('suppressed recipient is cancelled without delivery',async()=>{
    const f=fixture({suppressed:true});assert.equal(await f.one(),true);assert.deepEqual(f.marks,['cancelled']);assert.equal(f.sends(),0);
});
test('suppression lookup failure remains fail closed',async()=>{
    const error=Error('synthetic lookup failure');const f=fixture({suppressionError:error});
    await assert.rejects(f.one(),actual=>actual===error);assert.equal(f.sends(),0);assert.deepEqual(f.marks,[]);
});
