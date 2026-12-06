'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const crypto=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../backend/services/emailSesEventProcessor.js'),'utf8');
const moduleCopy={exports:{}};
vm.runInNewContext(source,{module:moduleCopy,exports:moduleCopy.exports,Buffer,
    require(name){
        if(name==='node:crypto')return crypto;
        assert.equal(name,'./emailSuppression');
        return {normalizeEmail:email=>email.trim().toLowerCase(),
            recipientHash:email=>crypto.createHash('sha256').update('synthetic-test:'+email).digest('hex')};
    }});
const {applyEvent}=moduleCopy.exports;
const parsed={type:'complaint',emails:['first@example.invalid','second@example.invalid'],
    providerMessageId:'synthetic-message',fingerprint:'synthetic-fingerprint'};
function fixture({failStage,rollbackFails=false,unmatched=false}={}){
    const calls=[],released=[];const primary=Error('synthetic SQL failure'),rollback=Error('synthetic rollback failure');
    let recipients=0;
    const pool={async connect(){return {release:error=>released.push(error),async query(sql,values){
        const stage=['BEGIN','COMMIT','ROLLBACK'].includes(sql)?sql:
            sql.includes('SELECT id')?'MATCH':sql.includes('INSERT INTO')?'SUPPRESS':
            sql.includes("state='cancelled'")?'CANCEL':'OUTCOME';
        calls.push({stage,values});
        if(stage==='MATCH')recipients++;
        if(stage==='ROLLBACK' && rollbackFails)throw rollback;
        if(stage===failStage)throw primary;
        return {rowCount:unmatched && stage==='MATCH' && recipients===2?0:1};
    }};}};
    return {pool,calls,released,primary,rollback};
}
for(const failStage of ['BEGIN','MATCH','SUPPRESS','CANCEL','OUTCOME','COMMIT'])
 for(const rollbackFails of [false,true])test(`${failStage} failure rejects event; failed rollback=${rollbackFails}`,async()=>{
    const f=fixture({failStage,rollbackFails});
    await assert.rejects(applyEvent(f.pool,parsed),error=>error===f.primary);
    assert.equal(f.calls.at(-1).stage,'ROLLBACK');
    assert.deepEqual(f.released,[rollbackFails?f.rollback:failStage==='COMMIT'?f.primary:undefined]);
    assert.equal(f.released.length,1);
 });
test('multiple recipients are processed in one acknowledged transaction',async()=>{
    const f=fixture();const result=await applyEvent(f.pool,parsed);
    assert.equal(result.affected,2);assert.equal(result.ignored,false);
    assert.deepEqual(f.calls.map(c=>c.stage),['BEGIN','MATCH','SUPPRESS','CANCEL','OUTCOME','MATCH','SUPPRESS','CANCEL','OUTCOME','COMMIT']);
    assert.deepEqual(f.released,[undefined]);
    const suppression=f.calls.filter(c=>c.stage==='SUPPRESS');
    assert.ok(suppression.every(c=>c.values[1]==='complaint'));
    assert.ok(suppression.every(c=>!JSON.stringify(c.values).includes('@')),'Suppression insertion uses a hash, not plaintext recipient');
});
test('unmatched later recipient rejects the entire transaction without commit',async()=>{
    const f=fixture({unmatched:true});await assert.rejects(applyEvent(f.pool,parsed),/UNMATCHED_SES_RECEIPT_RETRY_OR_DLQ/);
    assert.equal(f.calls.some(c=>c.stage==='COMMIT'),false);assert.equal(f.calls.at(-1).stage,'ROLLBACK');
    assert.deepEqual(f.released,[undefined]);
});
test('ignored event does not acquire any database connection',async()=>{
    const result=await applyEvent({connect(){assert.fail('Unexpected connection');}},{type:'ignored'});
    assert.equal(result.ignored,true);assert.equal(result.affected,0);
});
test('connection acquisition failure propagates unchanged',async()=>{
    const error=Error('synthetic connection failure');
    await assert.rejects(applyEvent({async connect(){throw error;}},parsed),actual=>actual===error);
});
