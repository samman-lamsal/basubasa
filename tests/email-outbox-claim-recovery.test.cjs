'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../backend/scripts/emailOutboxWorker.js'),'utf8');
function fixture({failAt,rollbackFails=false,empty=false,connectFails=false}={}){
    const queries=[],released=[];let sends=0,decrypts=0;
    const primary=Error('synthetic primary failure'),rollback=Error('synthetic rollback failure');
    const row={id:'synthetic-job',kind:'verification'};
    const client={async query(sql){
        const stage=sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK'?sql:
            /SELECT \*/.test(sql)?'SELECT':/state=\x27uncertain\x27/.test(sql)?'RECOVER':'CLAIM';
        queries.push(stage);
        if(stage==='ROLLBACK' && rollbackFails)throw rollback;
        if(stage===failAt)throw primary;
        return stage==='SELECT'?{rowCount:empty?0:1,rows:empty?[]:[row]}:{rowCount:1};
    },release(error){released.push(error);}};
    const pool={async connect(){if(connectFails)throw primary;return client;},
        query(){assert.fail('No subsequent database operation expected');}};
    const module={exports:{}};
    function requireMock(name){
        if(name==='dotenv')return {config(){}};
        if(name==='../db')return pool;
        if(name==='../services/emailOutbox')return {queueEnabled:()=>false,
            decrypt(){decrypts++;assert.fail('Must not decrypt after a failed claim');},tokenHash(){assert.fail('Unexpected token use');}};
        if(name==='../services/email')return {compose(){assert.fail('Unexpected composition');}};
        if(name==='../services/emailTransport')return {deliver(){sends++;assert.fail('Must not send');},isDefiniteThrottle:()=>false};
        if(name==='../services/emailSuppression')return {isSuppressed(){assert.fail('Unexpected suppression lookup');}};
        throw Error('Unapproved import');
    }
    requireMock.main={};
    vm.runInNewContext(source,{module,exports:module.exports,require:requireMock,process:{env:{}},console});
    return {worker:module.exports,queries,released,primary,rollback,row,sends:()=>sends,decrypts:()=>decrypts};
}
for(const empty of [false,true])test(`acknowledged claim commit releases normally (empty=${empty})`,async()=>{
    const f=fixture({empty});assert.equal(await f.worker.claim(),empty?null:f.row);
    assert.deepEqual(f.released,[undefined]);assert.equal(f.queries.at(-1),'COMMIT');
});
for(const failAt of ['BEGIN','RECOVER','SELECT','CLAIM']){
    for(const rollbackFails of [false,true])test(`${failAt} failure preserves cause; rollback failure=${rollbackFails}`,async()=>{
        const f=fixture({failAt,rollbackFails});await assert.rejects(f.worker.one(),error=>error===f.primary);
        assert.deepEqual(f.released,[rollbackFails?f.rollback:undefined]);
        assert.equal(f.queries.at(-1),'ROLLBACK');assert.equal(f.sends(),0);assert.equal(f.decrypts(),0);
    });
}
for(const empty of [false,true])for(const rollbackFails of [false,true])
    test(`uncertain COMMIT discards client and never sends (empty=${empty}, rollbackFails=${rollbackFails})`,async()=>{
        const f=fixture({failAt:'COMMIT',empty,rollbackFails});
        await assert.rejects(f.worker.one(),error=>error===f.primary);
        assert.deepEqual(f.released,[rollbackFails?f.rollback:f.primary]);
        assert.equal(f.queries.at(-1),'ROLLBACK');assert.equal(f.sends(),0);assert.equal(f.decrypts(),0);
    });
test('connection acquisition failure performs no query, release or send',async()=>{
    const f=fixture({connectFails:true});await assert.rejects(f.worker.one(),error=>error===f.primary);
    assert.deepEqual(f.queries,[]);assert.deepEqual(f.released,[]);assert.equal(f.sends(),0);
});
