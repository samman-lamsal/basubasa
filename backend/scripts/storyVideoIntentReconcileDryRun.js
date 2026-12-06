'use strict';
// WSL-only read-only database diagnostic. Deliberately never loads .env.r2.
// An R2 object check requires a separately reviewed, explicitly authorized stage.
const path=require('node:path');
const {SQL,MAX_CANDIDATES,reviewRows}=require('../services/storyVideoIntentReconciler');
async function run(){
  if(process.argv.length!==2)throw Error('Arguments rejected; this stage is database-only');
  if(!/microsoft/i.test(require('node:fs').readFileSync('/proc/sys/kernel/osrelease','utf8')))
    throw Error('WSL required');
  const dotenv=require('dotenv');
  dotenv.config({path:path.join(__dirname,'..','.env.test'),override:true,quiet:true});
  const required={NODE_ENV:'test',DB_NAME:'socialapp_test',DB_HOST:'/var/run/postgresql',DB_USER:'samman',BASUBASA_R2_FIRST:'0',BASUBASA_PUBLIC_R2_DELIVERY:'0'};
  for(const [key,val] of Object.entries(required))if(process.env[key]!==val)throw Error('Unsafe test configuration: '+key);
  if(process.env.R2_ACCESS_KEY_ID||process.env.R2_SECRET_ACCESS_KEY)throw Error('R2 credentials rejected');
  if(process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE==='1'||process.env.BASUBASA_MEDIA_CLEANUP_TOMBSTONE_ENABLED==='1')throw Error('Deletion feature flag enabled');
  const {Client}=require('pg');
  const db=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME,connectionTimeoutMillis:5000});
  try{
    await db.connect();
    await db.query('BEGIN READ ONLY');
    await db.query("SET LOCAL statement_timeout='10000ms'");
    const identity=(await db.query('SELECT current_database() AS db,current_user AS role')).rows[0];
    if(identity.db!=='socialapp_test'||identity.role!=='samman')throw Error('Wrong PostgreSQL identity');
    const result=await db.query(SQL,[MAX_CANDIDATES]);
    const totals=await reviewRows(result.rows);
    totals.truncated=result.rows.length===MAX_CANDIDATES; // conservative: may be more.
    console.log('STAGE3G2G RECONCILIATION CANDIDATE COUNTS:',JSON.stringify(totals));
    console.log('R2 OBJECT EXISTENCE: NOT CHECKED (INTENTIONALLY)');
    console.log('NO DATABASE WRITES, NO R2 CALLS, NO MEDIA DELETION');
  }finally{
    await db.query('ROLLBACK').catch(()=>{});
    await db.end().catch(()=>{});
  }
}
if(require.main===module)run().catch(error=>{console.error('STAGE3G2G READ-ONLY AUDIT FAILED:',error.code||error.message);process.exitCode=1});
module.exports={run};
