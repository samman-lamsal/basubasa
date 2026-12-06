'use strict';
// Isolated acceptance only: real restricted PG18 journal reader, simulated R2/AI.
// No public routes, real external storage, or production connections.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {Readable} = require('node:stream');
const {Pool} = require('pg');
const {createLocalAttestedModerationPort} = require('../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs');
const SOURCE=path.resolve(__dirname,'../backend/scripts/mediaSafetyRunOnce.js');
const ID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function requireSafeEnv(k, pattern) {
  const v=process.env[k];
  if(typeof v!=='string'|| !pattern.test(v)) throw Error('MISSING_PRIVATE_TEST_CONTEXT');
  return v;
}
function hasFlag() { return process.env.NODE_ENV==='test' && process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE==='YES'; }
function loadScheduler() {
  const src=fs.readFileSync(SOURCE,'utf8');
  const module={exports:{}};
  const blocked=()=>{throw Error('LEGACY_WORKER_WAS_CALLED');};
  const modules={
    dotenv:{config:()=>({})},
    '../db':{end:async()=>{}},
    '../services/mediaSafetyWorker':{runOne:blocked},
    '../services/mediaSafetyVideoWorker':{runOne:blocked},
    '../services/mediaSafetyCycle':{runModerationCycle:blocked},
    '../../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs':
      require('../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs')
  };
  function req(id){assert.ok(Object.hasOwn(modules,id),'UNEXPECTED_IMPORT');return modules[id];}
  req.main={};
  vm.runInNewContext(src,{module,exports:module.exports,require:req,process,console},{filename:'mediaSafetyRunOnce.js'});
  return module.exports.runOnce;
}
(async()=>{
  let scannerPool,webPool;
  try {
    if(!hasFlag())throw Error('NOT_EXPLICIT_ISOLATED_TEST');
    const socket=requireSafeEnv('BASUBASA_SCRATCH_PG_SOCKET',/^\/home\/samman\/basubasa-scanner-scratch-[a-z0-9_-]+\/socket$/);
    const database=requireSafeEnv('BASUBASA_SCRATCH_PG_DB',/^basubasa_scanner_scratch_[a-f0-9]{16}$/);
    const port=Number(requireSafeEnv('BASUBASA_SCRATCH_PG_PORT',/^[0-9]{5}$/));
    if(port<1024||port>65535)throw Error('UNSAFE_PORT');
    const scannerPass=requireSafeEnv('BASUBASA_SCRATCH_SCAN_PASSWORD',/^[A-Za-z0-9_-]{40,128}$/);
    const webPass=requireSafeEnv('BASUBASA_SCRATCH_WEB_PASSWORD',/^[A-Za-z0-9_-]{40,128}$/);
    const fixtures=JSON.parse(requireSafeEnv('BASUBASA_SCRATCH_SCAN_FIXTURES',/^\[.{1,2400}\]$/));
    assert.ok(Array.isArray(fixtures) && fixtures.length===2,'FIXTURE_COUNT');
    const meta=new Map();
    for(const f of fixtures){
      assert.ok(ID.test(f.id)&&ID.test(f.owner_account_id));
      assert.ok(/^[0-9a-f]{64}$/.test(f.sha));
      const bytes=Buffer.from(f.bytesBase64,'base64');
      assert.equal(bytes.length,f.size_bytes);
      const media={id:f.id,owner_account_id:f.owner_account_id,storage_provider:'r2',status:'ready',
        deleted_at:null,media_type:f.media_type,mime_type:f.mime_type,purpose:f.purpose,
        object_key:f.object_key,size_bytes:f.size_bytes};
      meta.set(f.id,{media,bytes,etag:f.etag,kind:f.bucket_kind});
    }
    const pgCommon={host:socket,port,database,ssl:false,max:2,connectionTimeoutMillis:5000,
      idleTimeoutMillis:1000,allowExitOnIdle:true};
    scannerPool=new Pool({...pgCommon,user:'basubasa_r2_scan_receipt_login',password:scannerPass});
    webPool=new Pool({...pgCommon,user:'basubasa_scanner_web_scratch',password:webPass});
    // Web and scanner LOGIN may not directly SELECT journal, regardless of fake R2 state.
    for(const pool of [scannerPool,webPool]) {
      const who=await pool.query('SELECT current_user AS u');
      assert.equal(who.rowCount,1);
      let denied=false;
      try {await pool.query('SELECT media_id FROM public.basubasa_r2_upload_attempts_review_v1 LIMIT 1');}
      catch(e){denied=e.code==='42501';}
      assert.ok(denied,'LOGIN_DIRECT_JOURNAL_ACCESS_DENIED');
    }
    let headCount=0,getCount=0,modCount=0,webCount=0;
    const fakeR2={
      async headObject({kind,key}) {
        headCount++;
        const val=Array.from(meta.values()).find(f=>f.kind===kind&&f.media.object_key===key);
        assert.ok(val,'UNRECOGNIZED_OBJECT');
        return {ContentLength:val.bytes.length,ContentType:val.media.mime_type,ETag:val.etag};
      },
      async getObject({kind,key,ifMatch}) {
        getCount++;
        const val=Array.from(meta.values()).find(f=>f.kind===kind&&f.media.object_key===key);
        assert.ok(val,'UNRECOGNIZED_OBJECT');
        assert.equal(ifMatch,val.etag,'CONDITIONAL_GET_REQUIRED');
        return {ContentLength:val.bytes.length,ContentType:val.media.mime_type,ETag:val.etag,
          Body:Readable.from([Buffer.from(val.bytes)])};
      }
    };
    const image=fixtures.find(f=>f.media_type==='image');
    const video=fixtures.find(f=>f.media_type==='video');
    assert.ok(image&&video);
    const makeWorker=id=>({runOne:async({readVerifiedR2Bytes})=>{
      assert.equal(typeof readVerifiedR2Bytes,'function');
      const val=meta.get(id);
      const scanned=await readVerifiedR2Bytes(val.media);
      assert.deepEqual(scanned,val.bytes,'EXACT_BYTES_RECEIVED_BY_MODERATION');
      // Synthetic moderation consumer: no OpenAI call or publication action.
      scanned.fill(0);
      modCount++;
    }});
    const portInstance=createLocalAttestedModerationPort({workerPool:scannerPool,webPool,r2:fakeR2,
      imageWorker:makeWorker(image.id),videoWorker:makeWorker(video.id)});
    const runOnce=loadScheduler();
    const logger={log(){},error(){}};
    const result=await runOnce({attestedCycle:portInstance,logger});
    assert.deepEqual({...result},{attempts:4,failed:0});
    assert.equal(modCount,4);assert.equal(getCount,4);assert.equal(headCount,8);
    // Same-size object substitution must fail three image scans; video continues.
    const value=meta.get(image.id);
    value.bytes=Buffer.alloc(value.bytes.length,7);
    let refused=false;
    try {await runOnce({attestedCycle:portInstance,logger});}
    catch(e){refused=e.code==='ModerationCyclePartialFailure' && e.failures===3;}
    assert.ok(refused,'SAME_SIZE_REPLACEMENT_MUST_FAIL');
    assert.equal(modCount,5,'ONLY_VIDEO_SCAN_SHOULD_PROCEED');
    assert.equal(getCount,8);
    const again=await scannerPool.query('SELECT current_user AS u');
    assert.equal(again.rows[0].u,'basubasa_r2_scan_receipt_login','ROLE_LEAK_AFTER_COMMIT');
    console.log(JSON.stringify({status:'PASS_REAL_PG18_SCANNER_RECEIPT_SCHEDULED_MOCK_R2_ONLY',
      checks_passed:['TWO_DISTINCT_PASSWORD_LOGINS','NO_DIRECT_JOURNAL_SELECT',
        'TRANSACTION_LOCAL_NOLOGIN_READER','FOUR_VERIFIED_SCANNER_READBACKS',
        'SAME_SIZE_REPLACEMENT_REJECTED','SEQUENTIAL_IMAGE_AND_VIDEO_CYCLE',
        'POOL_ROLE_RESETS_AFTER_COMMIT','NO_APPROVAL_OR_PUBLIC_R2'],
      readbacks:getCount,simulatedAI:true}));
  } catch(e) {
    const code=typeof e.code==='string'&&/^[A-Z0-9_]{2,60}$/.test(e.code)?e.code:null;
    console.log(JSON.stringify({status:'NO_GO',stage:'SCANNER_REAL_PG_INTEGRATION_FAILED',sqlstate:code}));
    process.exitCode=1;
  } finally {
    await Promise.allSettled([scannerPool?.end(),webPool?.end()].filter(Boolean));
  }
})();
