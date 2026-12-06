'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {record}=require('../backend/services/safeErrorLog');
const source=fs.readFileSync(path.join(__dirname,'../backend/scripts/emailSesSqsWorker.js'),'utf8');
const PRIVATE='SYNTHETIC_PRIVATE_RECIPIENT_AND_TOKEN';
function fixture({parseFails=false,applyFails=false,deleteFails=false,receiveFails=false,endFails=false,enabled=true}={}){
    const logs=[],actions=[];
    const failure=Object.assign(Error(PRIVATE),{code:PRIVATE,detail:PRIVATE});
    const endError=Error('synthetic close failure');
    class Receive {constructor(input){this.input=input;}}
    class Delete {constructor(input){this.input=input;}}
    class Client {
        async send(command){
            if(command instanceof Receive){actions.push('receive');if(receiveFails)throw failure;
                return {Messages:[{Body:PRIVATE,ReceiptHandle:'synthetic-receipt'}]};}
            assert.ok(command instanceof Delete);actions.push('delete');if(deleteFails)throw failure;
            return {};
        }
        destroy(){actions.push('destroy');}
    }
    const pool={async end(){actions.push('end');if(endFails)throw endError;}};
    const module={exports:{}};
    const process={env:{NODE_ENV:'production',BASUBASA_SES_EVENTS_ENABLED:enabled?'1':'0',
        BASUBASA_SES_REGION:'synthetic-region',BASUBASA_SES_EVENTS_SQS_URL:'https://sqs.synthetic-region.amazonaws.com/synthetic',
        BASUBASA_SES_SNS_TOPIC_ARN:'arn:aws:sns:synthetic-region:synthetic',
        BASUBASA_SES_IDENTITY_ARN:'arn:aws:ses:synthetic-region:synthetic',
        BASUBASA_SES_EVENTS_ACCESS_KEY_ID:'synthetic-not-a-key',
        BASUBASA_SES_EVENTS_SECRET_ACCESS_KEY:'synthetic-not-a-secret'}};
    function mockRequire(name){
        if(name==='dotenv')return {config(){}};
        if(name==='../db')return pool;
        if(name==='../services/emailSesEventProcessor')return {
            parseEvent(){actions.push('parse');if(parseFails)throw failure;return {synthetic:true};},
            async applyEvent(actual){assert.strictEqual(actual,pool);actions.push('apply');if(applyFails)throw failure;}};
        if(name==='../services/safeErrorLog')return {logError:(event,...values)=>logs.push(record(event,values))};
        throw Error('External dependency import forbidden');
    }
    mockRequire.main={};
    vm.runInNewContext(source,{module,exports:module.exports,require:mockRequire,process,
        console:{log:(...args)=>logs.push(args),error:(...args)=>logs.push(args)}});
    return {main:module.exports.main,logs,actions,pool,Client,failure,endError,
        sdk:{SQSClient:Client,ReceiveMessageCommand:Receive,DeleteMessageCommand:Delete}};
}
for(const kind of ['parseFails','applyFails','deleteFails'])test(`${kind}: sensitive failure details never reach logs`,async()=>{
    const f=fixture({[kind]:true});await f.main({sdk:f.sdk});
    assert.ok(!JSON.stringify(f.logs).includes(PRIVATE));
    assert.deepEqual(f.logs[0],{level:'error',event:'api.service',category:'unclassified'});
    if(kind!=='deleteFails')assert.equal(f.actions.includes('delete'),false,'Never acknowledge failed validation/persistence');
    assert.deepEqual(f.actions.slice(-2),['end','destroy']);
});
test('successful event is persisted before acknowledgement and resources close',async()=>{
    const f=fixture();await f.main({sdk:f.sdk});
    assert.deepEqual(f.actions,['receive','parse','apply','delete','end','destroy']);
});
test('database pool shutdown failure still destroys owned SDK client',async()=>{
    const f=fixture({endFails:true});await assert.rejects(f.main({sdk:f.sdk}),error=>error===f.endError);
    assert.deepEqual(f.actions.slice(-2),['end','destroy']);
});
test('receive failure cleans up without processing or acknowledging',async()=>{
    const f=fixture({receiveFails:true});await assert.rejects(f.main({sdk:f.sdk}),error=>error===f.failure);
    assert.deepEqual(f.actions,['receive','end','destroy']);
});
test('caller-owned injected pool and client are not closed by the worker',async()=>{
    const f=fixture();await f.main({sdk:f.sdk,pool:f.pool,client:new f.Client()});
    assert.equal(f.actions.includes('end'),false);assert.equal(f.actions.includes('destroy'),false);
});
test('disabled worker performs no provider or persistence operations',async()=>{
    const f=fixture({enabled:false});await assert.rejects(f.main({sdk:f.sdk}),/SES_EVENTS_WORKER_DISABLED/);
    assert.deepEqual(f.actions,[]);
});
