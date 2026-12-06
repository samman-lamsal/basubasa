"use strict";
const readiness = require('./identitySchemaReadiness');
const {normalizeAndOrderAccounts,acquireAccountScopedLocks}=require('./accountScopedCoordination');
const columns={
 posts:'id,account_id,media_id,anonymous_alias_id',comments:'id,account_id,post_id,parent_comment_id,anonymous_alias_id',
 reels:'id,account_id,video_media_id,thumbnail_media_id,anonymous_alias_id',reel_comments:'id,account_id,reel_id,parent_comment_id,anonymous_alias_id',
 media_assets:'id,owner_account_id',anonymous_aliases:'id,account_id,context_id'
};
function fail(){const e=new Error('Moderation scope changed or unavailable');e.code='MODERATION_SCOPE_UNAVAILABLE';return e;}
const reportSQL=`SELECT id,reporter_account_id,reviewed_by_account_id,status,post_id,comment_id,reel_id,reel_comment_id
 FROM public.reports WHERE id=$1`;
const noticeSQL=`SELECT id,recipient_account_id,actor_account_id,actor_anonymous_alias_id
 FROM public.notifications WHERE post_id=$1 OR comment_id=$2 OR reel_id=$3 OR reel_comment_id=$4
 ORDER BY id LIMIT 10001`;
// Exactly the route's DELETE predicates (one non-null target), locked in id order.
const noticeLockSQL=`SELECT id FROM public.notifications WHERE post_id=$1 OR comment_id=$2 OR reel_id=$3 OR reel_comment_id=$4
 ORDER BY id FOR UPDATE`;
// Writers lock root (Post/Reel) -> media -> parent comment. Use the same order to avoid lock cycles.
const LOCK_RANK={posts:0,reels:0,media_assets:1,comments:2,reel_comments:2};
async function discover(client,reportId,actorId,removeContent){
 const found=await client.query(reportSQL,[reportId]);if(found.rowCount!==1)throw fail();
 const report=found.rows[0],nodes=new Map(),accounts=[actorId,report.reporter_account_id,report.reviewed_by_account_id].filter(Boolean);
 // Do not depend on a production CHECK constraint alone during a gated rollout.
 // A corrupt or differently migrated report cannot safely define a lock set.
 if([report.post_id,report.comment_id,report.reel_id,report.reel_comment_id].filter(Boolean).length!==1)throw fail();
 async function add(table,id){
  if(!id)return null;const key=table+':'+id;if(nodes.has(key))return nodes.get(key).row;
  if(nodes.size>=512)throw fail();
  const q=await client.query(`SELECT ${columns[table]} FROM public.${table} WHERE id=$1`,[id]);
  const row=q.rows[0]||null;
  // Never silently omit a referenced parent, media or alias: doing so can
  // produce an incomplete account lock set for the later mutation.
  if(q.rowCount!==1||!row)throw fail();
  nodes.set(key,{table,id,row});
  const owner=row.account_id||row.owner_account_id;
  if(!owner)throw fail();
  accounts.push(owner);
  return row;
 }
 // Walk the full ancestor chain, not merely the immediate parent. A reply
 // may have ancestors with distinct account owners. Detect cycles and reject
 // parents belonging to another post/reel before acquiring any account locks.
 for(const [table,id] of [['posts',report.post_id],['comments',report.comment_id],['reels',report.reel_id],['reel_comments',report.reel_comment_id]]){
  if(!id)continue;
  if(table==='comments'||table==='reel_comments'){
   const rootField=table==='comments'?'post_id':'reel_id';
   const rootTable=table==='comments'?'posts':'reels';
   let row=await add(table,id),rootId=row[rootField];
   if(!rootId)throw fail();
   const visited=new Set();
   while(row){
    if(visited.has(row.id)||row[rootField]!==rootId)throw fail();
    visited.add(row.id);
    row=row.parent_comment_id?await add(table,row.parent_comment_id):null;
   }
   await add(rootTable,rootId);
  }else await add(table,id);
 }
 // The owning account of each linked alias is part of the coordination scope.
 // Fail closed on cross-account aliases rather than trusting an optional FK.
 for(const {row,table} of [...nodes.values()]){
  for(const id of [row.media_id,row.video_media_id,row.thumbnail_media_id]){
   if(!id)continue;
   const media=await add('media_assets',id);
   // An attached upload must be owned by the content account, not merely
   // included as a separate account in the lock set.
   if(media.owner_account_id!==row.account_id)throw fail();
  }
  if(row.anonymous_alias_id){
   const alias=await add('anonymous_aliases',row.anonymous_alias_id);
   // Aliases are scoped per Post/Reel context: the same account's alias
   // for unrelated content cannot authorize this row's identity.
   const context=table==='posts'||table==='reels'?row.id:
      table==='comments'?row.post_id:table==='reel_comments'?row.reel_id:null;
   if(alias.account_id!==row.account_id||!context||alias.context_id!==context)throw fail();
  }
 }
 let notices=[];
 if(removeContent){
  const q=await client.query(noticeSQL,[report.post_id,report.comment_id,report.reel_id,report.reel_comment_id]);notices=q.rows;
  // Notification rows are row-locked and deleted; their accounts are not mutated, so they do
  // not join the bounded account lock set (popular content stays removable).
  if(notices.length>10000)throw fail();
 }
 // Bound resource use without silently truncating a fan-out. The common helper
 // permits 16 distinct accounts; larger scopes require separate reviewed handling.
 const ids=normalizeAndOrderAccounts([...new Set(accounts.map(id=>id.toLowerCase()))]);
 const graph=[...nodes.values()].sort((a,b)=>(a.table+':'+a.id).localeCompare(b.table+':'+b.id,'en'));
 return {report,graph,notices,ids};
}
async function reportWriterCoordination(client,{reportId,user,role,adminOnly=false,removeContent=false}){
 // Closed-gate behavior and existing V1 APIs are preserved. Never enable until
 // every competing writer and installed trigger has independent acceptance.
 if(readiness.IDENTITY_SCHEMA_READY!==true||readiness.IDENTITY_WRITERS_READY!==true)return;
 // Removal is a single-row soft delete plus deletion of notifications that reference
 // the target. Replies, reactions and saves are never mutated (readers hide them through
 // the deleted root), so the mutated set is: target row + those notifications. Both are
 // row-locked below, after the ordered account locks and before the route's mutation.
 if(!user||!role||role.accountId!==user.id||!user.sessionId||!Number.isSafeInteger(user.authVersion))throw fail();
 const before=await discover(client,reportId,user.id,removeContent);
 await acquireAccountScopedLocks(client,before.ids);
 const locked=await client.query(`SELECT id,role,status,auth_version,deactivated_at,deletion_requested_at
  FROM public.accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[before.ids]);
 if(locked.rowCount!==before.ids.length)throw fail();
 const actor=locked.rows.find(a=>a.id===user.id);
 if(!actor||actor.status!=='active'||actor.role!==role.role||
  !(adminOnly?['admin']:['moderator','admin']).includes(actor.role)||actor.auth_version!==user.authVersion||
  actor.deactivated_at!=null||actor.deletion_requested_at!=null)throw fail();
 // Restricted SECURITY DEFINER share lock (same predicates); the runtime role holds
 // no sessions UPDATE privilege, which a direct FOR SHARE would require.
 const session=await client.query('SELECT id FROM public.basubasa_lock_session_for_share($1, $2)',[user.sessionId,user.id]);
 if(session.rowCount!==1)throw fail();
 await client.query('SELECT id FROM public.reports WHERE id=$1 FOR UPDATE',[reportId]);
 // Aliases are append-only for the runtime (no UPDATE/DELETE privilege, no writer); they are
 // revalidated by the second discovery below rather than row-locked.
 const lockOrder=before.graph.filter(n=>n.table!=='anonymous_aliases')
  .sort((a,b)=>LOCK_RANK[a.table]-LOCK_RANK[b.table]||a.id.localeCompare(b.id,'en'));
 for(const node of lockOrder)await client.query(`SELECT id FROM public.${node.table} WHERE id=$1 FOR UPDATE`,[node.id]);
 if(removeContent){
  const r=before.report,locked=await client.query(noticeLockSQL,[r.post_id,r.comment_id,r.reel_id,r.reel_comment_id]);
  if(JSON.stringify(locked.rows.map(x=>x.id))!==JSON.stringify(before.notices.map(x=>x.id)))throw fail();
 }
 const after=await discover(client,reportId,user.id,removeContent);
 if(JSON.stringify(before)!==JSON.stringify(after))throw fail();
 const stillLive=await client.query('SELECT id FROM public.basubasa_lock_session_for_share($1, $2)',[user.sessionId,user.id]);
 if(stillLive.rowCount!==1)throw fail();
 // Existing route now checks report assignment/status and target restrictions
 // using the same client; its mutations and audit commit atomically as before.
}
module.exports={reportWriterCoordination,discover};
