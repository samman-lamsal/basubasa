'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const {record}=require('../backend/services/safeErrorLog');
const source=fs.readFileSync(path.join(__dirname,'../backend/services/emailTransport.js'),'utf8');
function fixture({outcome='success',destroyFails=false,injected=false,fallback=true}={}){
    const actions=[],logs=[];const primary=Error('synthetic private provider failure');
    if(outcome==='throttle')primary.name='ThrottlingException';
    class Client {
        constructor(options){if(options)assert.equal(options.maxAttempts,1);}
        async send(){actions.push('send');if(['timeout','throttle'].includes(outcome))throw primary;
            return outcome==='unconfirmed'?{}:{MessageId:'synthetic-receipt'};}
        destroy(){actions.push('destroy');if(destroyFails)throw Object.assign(Error('SYNTHETIC_PRIVATE_CLEANUP'),{status:429});}
    }
    const sdk={SESv2Client:Client,SendEmailCommand:class {constructor(input){this.input=input;}}};
    const module={exports:{}};
    vm.runInNewContext(source,{module,exports:module.exports,
        process:{env:{NODE_ENV:'production',BASUBASA_SES_ACCESS_KEY_ID:'synthetic-not-a-key',
            BASUBASA_SES_SECRET_ACCESS_KEY:'synthetic-not-a-secret',BASUBASA_EMAIL_FALLBACK_RESEND:fallback?'1':'0'}},
        require(name){assert.equal(name,'./safeErrorLog');return {logError:(event,...values)=>logs.push(record(event,values))};}});
    const options={provider:'ses',ses:{sdk,...(injected?{client:new Client()}: {})},
        resend:{client:{emails:{async send(){actions.push('fallback');return {data:{id:'synthetic-fallback'}};}}}}};
    return {run:()=>module.exports.deliver({to:'synthetic@example.invalid',subject:'synthetic',text:'synthetic'},options),actions,logs,primary};
}
for(const destroyFails of [false,true])test(`confirmed send closes owned client without retry (cleanup fails=${destroyFails})`,async()=>{
    const f=fixture({destroyFails});const result=await f.run();
    assert.equal(result.provider,'ses');assert.equal(result.id,'synthetic-receipt');
    assert.deepEqual(f.actions,['send','destroy']);assert.ok(!JSON.stringify(f.logs).includes('SYNTHETIC_PRIVATE_CLEANUP'));
});
for(const destroyFails of [false,true])test(`uncertain timeout closes client and never falls back (cleanup fails=${destroyFails})`,async()=>{
    const f=fixture({outcome:'timeout',destroyFails});await assert.rejects(f.run(),error=>error===f.primary);
    assert.deepEqual(f.actions,['send','destroy']);
});
test('unconfirmed response closes client and never falls back',async()=>{
    const f=fixture({outcome:'unconfirmed',destroyFails:true});await assert.rejects(f.run(),/SES_RESPONSE_UNCONFIRMED/);
    assert.deepEqual(f.actions,['send','destroy']);
});
for(const destroyFails of [false,true])test(`definite throttle preserves one authorized fallback (cleanup fails=${destroyFails})`,async()=>{
    const f=fixture({outcome:'throttle',destroyFails});assert.equal((await f.run()).provider,'resend');
    assert.deepEqual(f.actions,['send','destroy','fallback']);
});
test('definite throttle with fallback disabled preserves original failure',async()=>{
    const f=fixture({outcome:'throttle',fallback:false});await assert.rejects(f.run(),error=>error===f.primary);
    assert.deepEqual(f.actions,['send','destroy']);
});
for(const outcome of ['success','timeout'])test(`caller-owned client remains open (${outcome})`,async()=>{
    const f=fixture({outcome,injected:true});
    if(outcome==='success')await f.run();else await assert.rejects(f.run(),error=>error===f.primary);
    assert.deepEqual(f.actions,['send']);
});
