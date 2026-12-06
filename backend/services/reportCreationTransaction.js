"use strict";

// Serializes active report submissions by reporter on a single PostgreSQL
// transaction. This prevents the existing SELECT-then-INSERT duplicate race
// between requests passing through the POST /api/reports endpoint.
// Database-enforced uniqueness remains a separately reviewed migration gate.
const {authorize} = require("./accountWriterTransaction");
const ACTIVE_DUPLICATE_INDEX_PREFIX = "basubasa_reports_active_unique_";
const TARGETS = Object.freeze({
    postId: {
        sql: `SELECT id FROM public.posts WHERE id=$1 AND deleted_at IS NULL
              AND (expires_at IS NULL OR expires_at > NOW())`
    },
    commentId: {
        sql: `SELECT c.id FROM public.comments c JOIN public.posts p ON p.id=c.post_id
              WHERE c.id=$1 AND c.deleted_at IS NULL AND p.deleted_at IS NULL
              AND (p.expires_at IS NULL OR p.expires_at > NOW())`
    },
    reelId: {
        sql: `SELECT id FROM public.reels WHERE id=$1 AND deleted_at IS NULL`
    },
    reelCommentId: {
        sql: `SELECT rc.id FROM public.reel_comments rc
              JOIN public.reels r ON r.id=rc.reel_id
              WHERE rc.id=$1 AND rc.deleted_at IS NULL AND r.deleted_at IS NULL`
    }
});

const DUPLICATE_SQL = `SELECT id FROM public.reports
  WHERE reporter_account_id=$1 AND status IN ('pending','reviewing')
    AND (($2::uuid IS NOT NULL AND post_id=$2)
      OR ($3::uuid IS NOT NULL AND comment_id=$3)
      OR ($4::uuid IS NOT NULL AND reel_id=$4)
      OR ($5::uuid IS NOT NULL AND reel_comment_id=$5))
  LIMIT 1`;
const INSERT_SQL = `INSERT INTO public.reports
  (reporter_account_id,post_id,comment_id,reel_id,reel_comment_id,reason,details)
  VALUES ($1,$2,$3,$4,$5,$6,$7)
  RETURNING id,post_id,comment_id,reel_id,reel_comment_id,
    reason,details,status,created_at`;

async function submitReportAtomic(pool, reporterId, payload, actor) {
    if (!actor || actor.id !== reporterId) throw Object.assign(new Error('Invalid reporter authority'), {code:'SOCIAL_AUTHORIZATION_DENIED'});
    const {postId=null,commentId=null,reelId=null,reelCommentId=null,reason,details=null}=payload;
    const entries=[['postId',postId],['commentId',commentId],['reelId',reelId],['reelCommentId',reelCommentId]].filter(([,id])=>id!=null);
    if(entries.length!==1||!TARGETS[entries[0][0]]) throw new TypeError('Exactly one report target required');
    const client=await pool.connect();
    let tx=false,commitAttempted=false,originalError,discard;
    try {
        await client.query('BEGIN');tx=true;
        await client.query("SET LOCAL lock_timeout = '3s'");
        await client.query("SET LOCAL statement_timeout = '15s'");
        // Every request by this reporter takes the same account-row lock
        // before examining active reports. A second transaction cannot
        // observe the old empty result before the first one commits.
        const account=await client.query(
            'SELECT id FROM public.accounts WHERE id=$1 FOR UPDATE',[reporterId]);
        if(account.rowCount!==1) return {kind:'missingReporter'};
        const revalidate=await authorize(client,[reporterId],{user:actor,allowRestricted:true});
        const [targetName,targetId]=entries[0];
        const exists=await client.query(TARGETS[targetName].sql,[targetId]);
        if(exists.rowCount!==1) return {kind:'missing'};
        const params=[reporterId,postId,commentId,reelId,reelCommentId];
        const duplicate=await client.query(DUPLICATE_SQL,params);
        if(duplicate.rowCount>0) return {kind:'duplicate'};
        const insert=await client.query(INSERT_SQL,[...params,reason,details]);
        if(insert.rowCount!==1||!insert.rows[0])throw Error('ReportInsertResultUnverified');
        await revalidate();
        commitAttempted=true;
        await client.query('COMMIT');
        tx=false;
        return {kind:'created',report:insert.rows[0]};
    } catch(error) {
        originalError=error;
        if(!tx || commitAttempted)discard=error;
        // A proposed unique database index will also fence direct inserts;
        // return the historical HTTP 409 when that index rejects a duplicate.
        // Never absorb a timeout, ambiguous COMMIT or unrelated constraint.
        if(!commitAttempted && error.code==='23505' && typeof error.constraint==='string' &&
           error.constraint.startsWith(ACTIVE_DUPLICATE_INDEX_PREFIX)) {
            return {kind:'duplicate'};
        }
        throw error;
    } finally {
        let rollbackError;
        if(tx && !commitAttempted){try {await client.query('ROLLBACK');}catch(error){rollbackError=error;}}
        try {client.release(rollbackError||discard);}catch(releaseError){if(!originalError && !rollbackError)throw releaseError;}
        if(rollbackError){
            if(originalError)throw originalError;
            const error=new Error('Report transaction rollback failed',{cause:rollbackError});
            error.code='REPORT_ROLLBACK_FAILED';
            throw error;
        }
    }
}
module.exports={submitReportAtomic};
