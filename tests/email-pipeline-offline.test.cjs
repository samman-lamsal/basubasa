'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const crypto=require('node:crypto');
const root=path.join(__dirname,'../backend');
const allowed=new Set(['scripts/emailOutboxWorker.js','services/emailOutbox.js','services/email.js',
    'services/emailTransport.js','services/emailSuppression.js','services/safeErrorLog.js']);
async function fixture({revoked=false,suppressed=false,timeout=false,throttle=false,markFails=false}={}){
    const events=[],sent=[];let row;const logs=[];
    const env={NODE_ENV:'production',BASUBASA_EMAIL_OUTBOX_ENABLED:'1',BASUBASA_EMAIL_PROVIDER:'ses',
        BASUBASA_EMAIL_SUPPRESSION_ENABLED:'1',BASUBASA_EMAIL_OUTBOX_KEY:Buffer.alloc(32,7).toString('base64'),
        BASUBASA_SES_ACCESS_KEY_ID:'synthetic-not-a-key',BASUBASA_SES_SECRET_ACCESS_KEY:'synthetic-not-a-secret'};
    const token='a'.repeat(64);const persistenceError=Object.assign(Error('synthetic persistence failure'),{status:429});
    const pool={async query(sql,values){
        if(sql.includes('INSERT INTO public.basubasa_email_outbox')){
            const [account_id,kind,recipient,payload_encrypted,nonce,tag]=values;
            row={id:'synthetic-id',account_id,kind,recipient,payload_encrypted,nonce,tag,attempts:0,state:'queued'};
            events.push('enqueue');return {rowCount:1};
        }
        if(sql.includes('FROM email_verification_tokens')){
            assert.equal(values[1],crypto.createHash('sha256').update(token).digest('hex'));
            events.push('proof');return {rowCount:revoked?0:1};
        }
        if(sql.includes('FROM public.basubasa_email_suppression')){
            assert.match(values[0],/^[a-f0-9]{64}$/);assert.ok(!values[0].includes('@'));
            events.push('suppression');return {rowCount:suppressed?1:0};
        }
        assert.ok(sql.includes("WHERE id=$1 AND state='sending'"));
        events.push('mark:'+values[1]);if(markFails)throw persistenceError;
        assert.equal(row.state,'sending');row.state=values[1];return {rowCount:1};
    },async connect(){return {release(error){assert.equal(error,undefined);events.push('release');},async query(sql){
        if(sql==='BEGIN'||sql==='COMMIT'){events.push(sql);return {rowCount:0};}
        if(sql.includes("state='uncertain'"))return {rowCount:0};
        if(sql.includes('SELECT *'))return {rowCount:1,rows:[{...row}]};
        assert.ok(sql.includes("SET state='sending'"));row.state='sending';return {rowCount:1};
    }};}};
    const sdk={SESv2Client:class{
        constructor(options){assert.equal(options.maxAttempts,1);}
        async send(command){events.push('send');sent.push(command.input);
            if(timeout)throw Error('synthetic timeout');
            if(throttle)throw Object.assign(Error('synthetic rejection'),{name:'ThrottlingException'});
            return {MessageId:'synthetic-provider-receipt'};}
        destroy(){events.push('destroy');}
    },SendEmailCommand:class{constructor(input){this.input=input;}}};
    const cache=new Map();
    function load(relative){
        assert.ok(allowed.has(relative),'Unapproved source import: '+relative);
        if(cache.has(relative))return cache.get(relative).exports;
        const module={exports:{}};cache.set(relative,module);
        function localRequire(name){
            if(name==='node:crypto')return crypto;
            if(name==='dotenv')return {config(){}};
            if(name==='../db')return pool;
            if(name==='@aws-sdk/client-sesv2')return sdk;
            assert.ok(name.startsWith('.'),'External dependency denied: '+name);
            return load(path.posix.normalize(path.posix.join(path.posix.dirname(relative),name))+'.js');
        }
        localRequire.main={};
        vm.runInNewContext(fs.readFileSync(path.join(root,relative),'utf8'),{module,exports:module.exports,
            require:localRequire,process:{env},Buffer,console:{error:value=>logs.push(value),log:value=>logs.push(value)}},
            {filename:relative});
        return module.exports;
    }
    const outbox=load('services/emailOutbox.js');
    await outbox.queueEmailTx(pool,'verification','synthetic-account','synthetic@example.invalid',{token});
    const worker=load('scripts/emailOutboxWorker.js');
    return {row,events,sent,logs,token,persistenceError,run:()=>worker.one()};
}
test('real encryption, decryption, proof hashing, suppression hashing and template compose connect to transport',async()=>{
    const f=await fixture();assert.equal(f.row.payload_encrypted.includes(Buffer.from(f.token)),false);
    assert.equal(await f.run(),true);assert.equal(f.row.state,'sent');assert.equal(f.sent.length,1);
    assert.ok(f.sent[0].Content.Simple.Body.Text.Data.includes(f.token));
    assert.ok(f.events.indexOf('COMMIT')<f.events.indexOf('send'));
    assert.ok(f.events.indexOf('suppression')<f.events.indexOf('send'));
    assert.ok(f.events.indexOf('destroy')<f.events.indexOf('mark:sent'));
    assert.ok(!JSON.stringify(f.logs).includes(f.token));
});
test('authenticated encryption tampering fails before proof or provider calls',async()=>{
    const f=await fixture();f.row.tag[0]^=1;await f.run();
    assert.equal(f.row.state,'failed');assert.equal(f.sent.length,0);assert.equal(f.events.includes('proof'),false);
});
test('revoked proof cancels without delivery',async()=>{
    const f=await fixture({revoked:true});await f.run();assert.equal(f.row.state,'cancelled');assert.equal(f.sent.length,0);
});
test('suppressed recipient cancels without delivery',async()=>{
    const f=await fixture({suppressed:true});await f.run();assert.equal(f.row.state,'cancelled');assert.equal(f.sent.length,0);
});
test('uncertain provider outcome never requeues the message',async()=>{
    const f=await fixture({timeout:true});await f.run();assert.equal(f.row.state,'uncertain');assert.equal(f.sent.length,1);
});
test('definite throttle follows existing bounded retry policy',async()=>{
    const f=await fixture({throttle:true});await f.run();assert.equal(f.row.state,'queued');assert.equal(f.sent.length,1);
});
test('persistence failure after provider receipt propagates without another send or transition',async()=>{
    const f=await fixture({markFails:true});await assert.rejects(f.run(),error=>error===f.persistenceError);
    assert.equal(f.sent.length,1);assert.deepEqual(f.events.filter(x=>x.startsWith('mark:')),['mark:sent']);
});
