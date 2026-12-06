'use strict';
// Admin-only late-intake integration. Default disabled pending SQL/ACL acceptance.
// Restricted to canonical Post + media identities that still exist in DB.
// No external storage access; never claims that bytes are preserved.
const rightsReviewTransaction = require('./rightsReviewTransaction');
const { assertModerationActorInTransaction } = require('./moderationActorTransactionGuard');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADVANCED_SEALS = new Set(['deleting', 'deleted', 'uncertain']);
const KNOWN_SEALS = new Set(['sealed','quarantined', ...ADVANCED_SEALS]);
const ADVANCED_QUEUES = new Set(['tombstoned','retry','complete','uncertain']);
const KNOWN_QUEUES = new Set(['candidate','held', ...ADVANCED_QUEUES]);
const denial = (status,error) => ({abort:true,status,error});

async function createTrustedLateChildPostIncident(pool,req,body) {
  if (process.env.BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED !== '1')
    return denial(404,'Endpoint unavailable');
  if (!pool || typeof pool.connect !== 'function' || !req || !req.user ||
      !req.admin || !UUID.test(req.user.id || '') ||
      req.user.id !== req.admin.accountId || req.admin.role!=='admin') return denial(403,'Trusted administrator required');
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body,'postId') ||
      !UUID.test(body.postId)) return denial(400,'Only a canonical Post ID is accepted');
  const postId=body.postId.toLowerCase();

  return rightsReviewTransaction(pool, async client => {
    await assertModerationActorInTransaction(client,req,true);
    // Serialize separate reviewer actions against the same Post.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text,7234))',[postId]);
    const discovery=await client.query('SELECT account_id FROM public.posts WHERE id=$1',[postId]);
    if(discovery.rowCount!==1 || !UUID.test(discovery.rows[0]?.account_id||''))
      return denial(404,'Canonical Post unavailable');
    if(discovery.rows[0].account_id===req.user.id)return denial(403,'Cannot review own Post');
    // Account deletion and restriction serialize before the Post lock.
    const owner=await client.query('SELECT id,status FROM public.accounts WHERE id=$1 FOR UPDATE',
      [discovery.rows[0].account_id]);
    if(owner.rowCount!==1 || owner.rows[0]?.id!==discovery.rows[0].account_id || typeof owner.rows[0]?.status!=='string')
      return denial(404,'Canonical account unavailable');
    const p = await client.query(
      `SELECT id,account_id,media_id,deleted_at FROM public.posts
       WHERE id=$1 FOR UPDATE`, [postId]);
    if (p.rowCount !== 1 || !UUID.test(p.rows[0]?.id || '') ||
        !UUID.test(p.rows[0]?.account_id || '') ||
        p.rows[0]?.id!==postId || p.rows[0]?.account_id!==owner.rows[0].id ||
        !UUID.test(p.rows[0]?.media_id || ''))
      return denial(404,'Canonical Post/media unavailable');
    const post = p.rows[0];
    if (post.account_id === req.user.id) return denial(403,'Cannot review own Post');

    // The caller supplies no media ID or owner ID. Verify ownership in DB.
    const seal = await client.query(`SELECT state
      FROM public.basubasa_media_deletion_seals_v1
      WHERE media_id=$1 FOR UPDATE`,[post.media_id]);
    if (seal.rowCount > 1 || (seal.rowCount === 1 &&
        !KNOWN_SEALS.has(seal.rows[0]?.state)))
      return denial(503,'Unknown deletion-seal state');
    const m = await client.query(`SELECT id,owner_account_id,status,deleted_at
      FROM public.media_assets WHERE id=$1 FOR SHARE`,[post.media_id]);
    if (m.rowCount !== 1 || m.rows[0]?.id !== post.media_id ||
        m.rows[0]?.owner_account_id !== post.account_id ||
        !Object.hasOwn(m.rows[0],'deleted_at'))
      return denial(404,'Canonical media ownership unavailable');
    const queue = await client.query(`SELECT state
      FROM public.basubasa_media_cleanup_queue WHERE media_id=$1`,[post.media_id]);
    if (queue.rowCount > 1 || (queue.rowCount === 1 &&
        !KNOWN_QUEUES.has(queue.rows[0]?.state)))
      return denial(503,'Unknown cleanup queue state');
    const sealState=seal.rowCount===1?seal.rows[0].state:null;
    const queueState=queue.rowCount===1?queue.rows[0].state:null;
    const physicallyUncertain = ADVANCED_SEALS.has(sealState) ||
        ADVANCED_QUEUES.has(queueState) || m.rows[0].deleted_at !== null;
    // Normal incidents must use the established urgent workflow. Never use
    // this candidate to bypass a required effective hold before deletion.
    if (!physicallyUncertain) return denial(409,'Not a late deletion incident');

    const prior=await client.query(`SELECT id FROM public.basubasa_child_safety_reports
      WHERE content_type='post' AND content_id=$1 AND media_id=$2
        AND status IN ('urgent','reported','confirmed') LIMIT 1 FOR UPDATE`,
      [post.id,post.media_id]);
    if (prior.rowCount !== 0) return denial(409,'Active child-safety incident already exists');

    // Fails closed on an uninstalled migration or missing restricted INSERT
    // privilege. The new BEFORE INSERT SQL status trigger must derive the
    // uncertainty from database state, NOT caller input.
    const r=await client.query(`INSERT INTO public.basubasa_child_safety_reports
      (source_report_id,detected_by,target_account_id,content_type,content_id,
       media_id,status,intake_actor_id)
      VALUES (NULL,'moderator_review',$1,'post',$2,$3,'urgent',$4)
      RETURNING id,status,preservation_unconfirmed`,
      [post.account_id,post.id,post.media_id,req.user.id]);
    if (r.rowCount !== 1 || !UUID.test(r.rows[0]?.id || '') ||
        r.rows[0]?.status !== 'urgent' ||
        r.rows[0]?.preservation_unconfirmed !== true)
      throw new Error('No durable, explicitly uncertain child-safety incident receipt');

    // One transaction: incident and account restriction commit together.
    if(owner.rows[0].status==='active'){
      const restricted=await client.query(`UPDATE public.accounts SET status='restricted'
        WHERE id=$1 AND status='active' RETURNING id`,[post.account_id]);
      if(restricted.rowCount!==1 || restricted.rows[0]?.id!==post.account_id)
        throw new Error('Child safety restriction was not persisted');
    }
    await assertModerationActorInTransaction(client,req,true);
    return {abort:false, incident:{id:r.rows[0].id,status:'urgent',
      preservationUnconfirmed:true,physicalPreservationVerified:false}};
  },'abort');
}
module.exports=Object.freeze({createTrustedLateChildPostIncident});
