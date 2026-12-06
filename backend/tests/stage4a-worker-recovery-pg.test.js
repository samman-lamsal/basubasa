"use strict";
const {test,after}=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const path=require("node:path");
require("dotenv").config({path:path.resolve(__dirname,"../.env.test"),override:true,quiet:true});
if(process.env.DB_NAME!=="socialapp_test")throw Error("Strict test database required");
const {Pool}=require("pg");
const {recoverExpiredProcessingLeases}=require("../services/mediaSafetyLeaseRecovery");
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});

test("real PostgreSQL: exhaustion recovery is type-specific, bounded, lease-aware and fail-closed",async()=>{
 const c=await pool.connect();
 try {
  await c.query("BEGIN");
  const d=await c.query("SELECT current_database() AS name");
  assert.equal(d.rows[0].name,"socialapp_test");
  await c.query("CREATE TEMP TABLE media_assets (id uuid PRIMARY KEY, media_type varchar NOT NULL) ON COMMIT DROP");
  await c.query(`CREATE TEMP TABLE media_safety_jobs (
      media_id uuid PRIMARY KEY, status varchar NOT NULL, attempts integer NOT NULL,
      lease_expires_at timestamptz, updated_at timestamptz DEFAULT NOW(),
      completed_at timestamptz, last_error_code varchar,
      model_provider text, model_version text, result_summary jsonb) ON COMMIT DROP`);
  const entries=[
    ["video","processing",3,-10],
    ["video","processing",3,10],
    ["video","processing",2,-10],
    ["video","error",3,-10],
    ["image","processing",3,-10],
    ["image","processing",2,-10]
  ];
  const ids=[];
  for (const [type,status,attempts,offset] of entries){
    const id=randomUUID();ids.push(id);
    await c.query("INSERT INTO media_assets(id,media_type) VALUES($1,$2)",[id,type]);
    await c.query(`INSERT INTO media_safety_jobs(media_id,status,attempts,lease_expires_at,model_provider,model_version,result_summary) VALUES($1,$2,$3,NOW()+($4::integer * INTERVAL '1 minute'),'openai','test-model','{"previous":true}'::jsonb)`,[id,status,attempts,offset]);
  }
  assert.equal(await recoverExpiredProcessingLeases(c,"video",1),1);
  assert.equal(await recoverExpiredProcessingLeases(c,"video",1),0);
  assert.equal(await recoverExpiredProcessingLeases(c,"image"),1);
  const rows=await c.query("SELECT media_id::text AS id,status,attempts,lease_expires_at,completed_at,last_error_code,model_provider,model_version,result_summary FROM media_safety_jobs");
  const get=(i)=>rows.rows.find(x=>x.id===ids[i]);
  for(const i of [0,4]){
    assert.equal(get(i).status,"review");
    assert.equal(get(i).model_provider,null);
    assert.equal(get(i).model_version,null);
    assert.deepEqual(get(i).result_summary,{});
    assert.equal(get(i).attempts,3);
    assert.equal(get(i).last_error_code,"LeaseExpiredRetriesExhausted");
    assert.equal(get(i).lease_expires_at,null);
    assert.ok(get(i).completed_at);
  }
  for(const i of [1,2,3,5]){
    assert.equal(get(i).status,entries[i][1]);
    assert.equal(get(i).last_error_code,null);
    assert.equal(get(i).model_provider,"openai");
    assert.equal(get(i).model_version,"test-model");
    assert.deepEqual(get(i).result_summary,{previous:true});
  }
  console.log("STAGE4A TEMP-TABLE LEASE RECOVERY: PASSED (NO REAL MEDIA ROWS TOUCHED)");
 } finally {
  await c.query("ROLLBACK").catch(()=>{});
  c.release();
 }
});
after(async()=>{await pool.end();});
