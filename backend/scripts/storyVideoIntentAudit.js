'use strict';
// WSL-only database counts. No R2 connections, object keys, or user data printed.
const path=require('node:path');
const ROOT=path.resolve(__dirname,'..');
const SQL=`
SELECT COUNT(*)::int AS intent_rows,
  COUNT(*) FILTER(WHERE i.status='committed' AND m.id IS NOT NULL)::int AS committed_and_recorded,
  COUNT(*) FILTER(WHERE i.status='uploading' AND i.created_at<NOW()-INTERVAL '48 hours')::int AS stale_uploading_48h,
  COUNT(*) FILTER(WHERE i.status='needs_reconciliation')::int AS reconciliation_needed,
  COUNT(*) FILTER(WHERE i.status='committed' AND m.id IS NULL)::int AS committed_without_media,
  COUNT(*) FILTER(WHERE m.id IS NOT NULL AND (m.object_key<>i.object_key OR m.storage_provider<>'r2'))::int AS metadata_mismatch
FROM public.story_video_upload_intents i
LEFT JOIN public.media_assets m ON m.id=i.media_id`;
async function main(){
 require('dotenv').config({path:path.join(ROOT,'.env.test'),override:true,quiet:true});
 for(const [k,v] of Object.entries({NODE_ENV:'test',DB_NAME:'socialapp_test',DB_HOST:'/var/run/postgresql',DB_USER:'samman'}))
   if(process.env[k]!==v)throw Error('Unsafe Stage3G2F audit: '+k);
 if(process.env.R2_ACCESS_KEY_ID||process.env.R2_SECRET_ACCESS_KEY)throw Error('Cloud credentials not permitted');
 const {Client}=require('pg');
 const c=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,connectionTimeoutMillis:5000});
 try{await c.connect();await c.query('BEGIN READ ONLY');
   await c.query("SET LOCAL statement_timeout='10000ms'");
   const id=(await c.query('SELECT current_database() AS db,current_user AS role')).rows[0];
   if(id.db!=='socialapp_test'||id.role!=='samman')throw Error('Unexpected database identity');
   console.log('STAGE3G2F JOURNAL COUNTS:',JSON.stringify((await c.query(SQL)).rows[0]));
   console.log('NO R2 REQUESTS; NO MEDIA DELETED; NO DB WRITES');
 }finally{await c.query('ROLLBACK').catch(()=>{});await c.end().catch(()=>{});}
}
if(require.main===module)main().catch(e=>{console.error('STAGE3G2F AUDIT FAILED:',e.code||e.message);process.exitCode=1;});
module.exports={SQL};
