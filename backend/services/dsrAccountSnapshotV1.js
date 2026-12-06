'use strict';
/*
 * DSR Stage 5A: bounded, consistent, READ-ONLY account snapshot COLLECTOR.
 * It is intentionally NOT a complete or approved DSR export generator.
 * This module NEVER calls the Stage 4 writer and never returns a ready:true
 * attestation. An exhaustive schema/privacy coverage audit is required first.
 */
const crypto = require('node:crypto');
const {validId, MAX_EXPORT_BYTES} = require('./dsrExportEnvelope');
const READER_LOGIN = 'basubasa_dsr_export_reader';
const MAX_ROWS = 2500;
const SNAPSHOT_SCHEMA = 'basubasa-dsr-scoped-snapshot-v1';
const col = (table, columns, predicate, order) => Object.freeze({table,columns, predicate,order});
// Every column is reviewed; never use SELECT *, to_jsonb(row), or trust a client
// supplied table/where clause. Cross-account association columns stay as IDs.
const CATEGORY_PLAN = Object.freeze({
  account: col('accounts', ['id','account_type','email','status','created_at','updated_at','email_verified_at','deactivated_at','deletion_requested_at'], 'id=$1::uuid','id'),
  profile: col('normal_profiles',['account_id','username','display_name','bio','avatar_url','created_at','avatar_media_id','is_private'],'account_id=$1::uuid','account_id'),
  anonymous_aliases: col('anonymous_aliases',['id','account_id','public_alias','context_id','created_at'],'account_id=$1::uuid','id'),
  posts: col('posts',['id','account_id','anonymous_alias_id','content','created_at','expires_at','deleted_at','media_id','posting_mode'],'account_id=$1::uuid','id'),
  post_comments: col('comments',['id','post_id','account_id','anonymous_alias_id','parent_comment_id','content','created_at','deleted_at','author_mode'],'account_id=$1::uuid','id'),
  reels: col('reels',['id','account_id','anonymous_alias_id','video_media_id','thumbnail_media_id','caption','duration_ms','width','height','created_at','deleted_at'],'account_id=$1::uuid','id'),
  reel_comments: col('reel_comments',['id','reel_id','account_id','anonymous_alias_id','parent_comment_id','content','created_at','deleted_at','gif_provider','gif_provider_id','author_mode'],'account_id=$1::uuid','id'),
  stories: col('stories',['id','account_id','media_id','caption','audience','created_at','expires_at','deleted_at','duration_ms'],'account_id=$1::uuid','id'),
  highlights: col('story_highlights',['id','account_id','title','created_at','updated_at','deleted_at'],'account_id=$1::uuid','id'),
  highlight_items: col('story_highlight_items',['highlight_id','story_id','position','added_at'],`EXISTS (SELECT 1 FROM public.story_highlights h WHERE h.id=t.highlight_id AND h.account_id=$1::uuid)`,'highlight_id, story_id'),
  likes_dislikes: col('reactions',['account_id','post_id','reaction','created_at'],'account_id=$1::uuid','post_id'),
  reel_likes_dislikes: col('reel_reactions',['account_id','reel_id','reaction','created_at'],'account_id=$1::uuid','reel_id'),
  saved_posts: col('saved_posts',['account_id','post_id','created_at'],'account_id=$1::uuid','post_id'),
  saved_reels: col('saved_reels',['account_id','reel_id','created_at'],'account_id=$1::uuid','reel_id'),
  following: col('follows',['follower_account_id','followed_account_id','created_at'],'follower_account_id=$1::uuid','followed_account_id'),
  follow_requests_sent: col('follow_requests',['requester_account_id','target_account_id','created_at'],'requester_account_id=$1::uuid','target_account_id'),
  blocked_accounts: col('blocks',['blocker_account_id','blocked_account_id','created_at'],'blocker_account_id=$1::uuid','blocked_account_id'),
  received_notifications: col('notifications',['id','recipient_account_id','type','post_id','comment_id','is_read','created_at','reel_id','reel_comment_id'],'recipient_account_id=$1::uuid','id'),
  uploaded_media: col('media_assets',['id','owner_account_id','media_type','mime_type','size_bytes','width','height','status','created_at','deleted_at','purpose','public_delivery_status'],'owner_account_id=$1::uuid','id'),
  story_views_made: col('story_views',['story_id','viewer_account_id','first_viewed_at'],'viewer_account_id=$1::uuid','story_id'),
  privacy_consents: col('basubasa_consent_records',['id','account_id','consent_purpose','consent_version','action','method','created_at'],'account_id=$1::uuid','id'),
  dsr_requests: col('basubasa_data_subject_requests',['id','account_id','request_type','status','scope_description','decision_note','deadline_at','processed_at','created_at','updated_at'],'account_id=$1::uuid','id'),
  user_reports: col('reports',['id','reporter_account_id','post_id','comment_id','reel_id','reel_comment_id','reason','details','status','created_at','reviewed_at','action_taken'],'reporter_account_id=$1::uuid','id'),
  illegal_reports_submitted: col('basubasa_illegal_content_reports',['id','reporter_account_id','target_type','target_id','illegality_category','explanation','legal_reference','status','decision_note','created_at','processed_at'],'reporter_account_id=$1::uuid','id'),
});
const dangerous = /(password|secret|(?:^|_)token|private_key|session|object_key|encrypted|ip_address|evidence_preserved_ref)/i;
for (const [category, plan] of Object.entries(CATEGORY_PLAN)) {
  if (!/^[a-z][a-z0-9_]*$/.test(category) || !/^[a-z][a-z0-9_]*$/.test(plan.table) ||
      plan.columns.some(c => !/^[a-z][a-z0-9_]*$/.test(c) || dangerous.test(c))) {
    throw new Error('Unsafe DSR export projection');
  }
}
class SnapshotError extends Error {constructor(message){super(message);this.name='SnapshotError';}}
function digest(text){return crypto.createHash('sha256').update(text).digest('hex');}
function sqlFor(plan){
  return `SELECT ${plan.columns.map(c=>'t."'+c+'"').join(', ')} FROM public."${plan.table}" t WHERE ${plan.predicate} ORDER BY ${plan.order} LIMIT ${MAX_ROWS+1}`;
}
function matchesOwner(name, item, accountId) {
  const plan = CATEGORY_PLAN[name];
  const ownerKey = ['account','highlights','anonymous_aliases','posts','post_comments','reels','reel_comments','stories','likes_dislikes','reel_likes_dislikes','saved_posts','saved_reels','privacy_consents','dsr_requests'].includes(name) ? (name==='account'?'id':'account_id') :
    ({profile:'account_id',following:'follower_account_id',follow_requests_sent:'requester_account_id',blocked_accounts:'blocker_account_id',received_notifications:'recipient_account_id',uploaded_media:'owner_account_id',story_views_made:'viewer_account_id',user_reports:'reporter_account_id',illegal_reports_submitted:'reporter_account_id'}[name]);
  if (name==='highlight_items') return true; // DB-owned EXISTS predicate; no owner column on item table.
  return Boolean(plan && ownerKey && typeof item[ownerKey]==='string' && item[ownerKey].toLowerCase()===accountId.toLowerCase());
}
function safeRelease(client,err){try{client.release(err||undefined);}catch(_){} }
async function collectScopedAccountSnapshot({pool,requestId,accountId}={}){
  if (!pool || typeof pool.connect!=='function' || !validId(requestId) || !validId(accountId))
    throw new SnapshotError('Invalid private export request');
  let client, begun=false, failure=null, commitAttempted=false, committed=false;
  try {
    client=await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'); begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const role=await client.query(`SELECT current_user AS current_role, session_user AS login_role, current_setting('transaction_read_only') AS read_only`);
    if(role.rowCount!==1 || role.rows?.[0]?.current_role!==READER_LOGIN || role.rows?.[0]?.login_role!==READER_LOGIN || role.rows?.[0]?.read_only!=='on')
      throw new SnapshotError('Dedicated read-only DSR export reader required');
    const request=await client.query('SELECT id,account_id,request_type,status FROM public.basubasa_data_subject_requests WHERE id=$1::uuid AND account_id=$2::uuid',[requestId,accountId]);
    if(request.rowCount!==1 || request.rows[0]?.id?.toLowerCase()!==requestId.toLowerCase() ||
       request.rows[0]?.account_id?.toLowerCase()!==accountId.toLowerCase() ||
       !['access','portability'].includes(request.rows[0]?.request_type) || request.rows[0]?.status!=='processing')
      throw new SnapshotError('DSR request not available for snapshot');
    const datasets={}; const manifest={};
    for(const [name,plan] of Object.entries(CATEGORY_PLAN)){
      const result=await client.query(sqlFor(plan),[accountId]);
      if(!Number.isInteger(result.rowCount) || result.rowCount!==result.rows?.length || result.rowCount>MAX_ROWS)
        throw new SnapshotError('DSR dataset exceeds safe row limit');
      const rows=result.rows.map(row=>{
        if(!row || typeof row!=='object' || Array.isArray(row) || !matchesOwner(name,row,accountId))
          throw new SnapshotError('DSR snapshot ownership assertion failed');
        const observed=Object.keys(row);
        if(observed.length!==plan.columns.length || observed.some(k=>!plan.columns.includes(k)))
          throw new SnapshotError('Unexpected DSR snapshot projection');
        return row;
      });
      datasets[name]=rows;
      const encoded=JSON.stringify(rows);
      manifest[name]={table:plan.table,rows:rows.length,sha256:digest(encoded)};
    }
    if(datasets.account.length !== 1) throw new SnapshotError('Subject account missing from snapshot');
    const snapshot={schema:SNAPSHOT_SCHEMA,requestId,accountId,coverage:'scoped_core_only_not_full',manifest,datasets};
    const plaintext=Buffer.from(JSON.stringify(snapshot),'utf8');
    if(plaintext.length>MAX_EXPORT_BYTES) throw new SnapshotError('DSR snapshot exceeds encrypted artifact limit');
    commitAttempted=true;
    await client.query('COMMIT'); committed=true;
    // Not a completeness attestation. Cannot satisfy the Stage 4 writer.
    return {snapshot,plaintext,scopeComplete:false,ready:false};
  } catch(err) {failure=err;throw err;}
  finally{
    if(client){
      if(begun&&!commitAttempted&&!committed){try{await client.query('ROLLBACK');}catch(rollbackError){if(!failure)failure=rollbackError;}}
      safeRelease(client,failure);
    }
  }
}
module.exports={collectScopedAccountSnapshot,SnapshotError,SNAPSHOT_SCHEMA,READER_LOGIN,CATEGORY_PLAN,MAX_ROWS,sqlFor};
