'use strict';

// Stage 4B3A: an explicit, unpublished, backend-only promotion primitive.
// No HTTP route, scheduled job, or CLI invokes this module automatically.
// Public Reel and case updates are atomic. Original R2 source is retained.
// WARNING: R2 signed URLs issued before the Stage 4A hold cannot be recalled.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VIDEO_KEY = /^reels\/videos\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.mp4$/i;

function enabled() {
    return process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED === '1' &&
        process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED === '1' &&
        process.env.BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED === '1';
}

const SNAPSHOT = `/* stage4b3-snapshot */
 SELECT c.id,c.reel_id,c.owner_account_id,c.source_video_media_id,
        c.muted_video_media_id,c.status AS case_status,
        r.account_id AS reel_owner_id,r.video_media_id,r.deleted_at AS reel_deleted_at,
        a.status AS owner_status,
        (a.suspended_until IS NULL OR a.suspended_until <= NOW()) AS owner_not_suspended,
        source.owner_account_id AS source_owner_id,
        source.status AS source_status,source.deleted_at AS source_deleted_at,
        muted.owner_account_id AS muted_owner_id,
        muted.storage_provider,muted.object_key,muted.media_type,muted.purpose,
        muted.mime_type,muted.size_bytes,
        muted.status AS muted_media_status,muted.deleted_at AS muted_deleted_at,
        muted.public_delivery_status,muted.public_delivery_approved_at
 FROM public.basubasa_reel_audio_cases c
 JOIN public.reels r ON r.id=c.reel_id
 JOIN public.accounts a ON a.id=c.owner_account_id
 JOIN public.media_assets source ON source.id=c.source_video_media_id
 JOIN public.media_assets muted ON muted.id=c.muted_video_media_id
 WHERE c.id=$1::uuid`;

function validate(row,id) {
    if (!row || row.id !== id || row.case_status !== 'rendered' ||
        !UUID.test(row.reel_id) || !UUID.test(row.owner_account_id) ||
        !UUID.test(row.source_video_media_id) || !UUID.test(row.muted_video_media_id) ||
        row.source_video_media_id === row.muted_video_media_id ||
        row.reel_owner_id !== row.owner_account_id ||
        row.video_media_id !== row.source_video_media_id ||
        row.reel_deleted_at !== null || row.owner_status !== 'active' ||
        row.owner_not_suspended !== true ||
        row.source_owner_id !== row.owner_account_id ||
        row.source_status !== 'ready' || row.source_deleted_at !== null ||
        row.muted_owner_id !== row.owner_account_id ||
        row.storage_provider !== 'r2' || row.media_type !== 'video' ||
        row.purpose !== 'reel' || row.mime_type !== 'video/mp4' ||
        row.muted_media_status !== 'ready' || row.muted_deleted_at !== null ||
        row.public_delivery_status !== 'approved' || !row.public_delivery_approved_at ||
        row.object_key !== `reels/videos/${row.muted_video_media_id}.mp4` ||
        !VIDEO_KEY.test(row.object_key) ||
        !Number.isSafeInteger(Number(row.size_bytes)) ||
        Number(row.size_bytes) < 16 || Number(row.size_bytes) >= 50_000_000) {
        throw new Error('Muted Reel is not approved or the audio case/source changed');
    }
    return row;
}

// Check the *real* sample scan even after moderator approval. Synthetic test-only
// data must never be used to run this module against a production database.
const CLEAR_SCAN = `/* stage4b3-clear-scan */
 SELECT 1 FROM public.media_safety_jobs j
 WHERE j.media_id=$1::uuid
   AND j.status='review' AND j.model_provider='openai'
   AND j.completed_at IS NOT NULL AND j.last_error_code IS NULL
   AND j.result_summary->>'scan_type'='sampled_video_frames'
   AND (j.result_summary->>'frames_scanned') ~ '^(1[0-2]|[1-9])$'
   AND j.result_summary->'further_review_required'='true'::jsonb
   AND CASE WHEN jsonb_typeof(j.result_summary->'review_frame_numbers')='array'
       THEN jsonb_array_length(j.result_summary->'review_frame_numbers')
       ELSE -1 END = 0
   -- A missing flagged-frame list is incomplete scanner evidence, NOT
   -- a clear result. Require both independently provided empty arrays.
   AND CASE WHEN jsonb_typeof(j.result_summary->'flagged_frame_numbers')='array'
       THEN jsonb_array_length(j.result_summary->'flagged_frame_numbers')
       ELSE -1 END = 0
 FOR SHARE`;

const LAST_REVIEW = `/* stage4b3-last-review */
 SELECT decision,reviewer_account_id
 FROM public.media_delivery_reviews
 WHERE media_id=$1::uuid
 ORDER BY created_at DESC,id DESC
 LIMIT 1`;

function sameSnapshot(a,b) {
    return a.muted_video_media_id === b.muted_video_media_id &&
        a.source_video_media_id === b.source_video_media_id &&
        a.object_key === b.object_key &&
        Number(a.size_bytes) === Number(b.size_bytes);
}

// Invoked only by an audited, separately authorized internal worker in later stages.
// This primitive deliberately does not expose a route and does not trigger itself.
async function publishApprovedMutedReel({caseId,pool,r2}) {
    if (!enabled()) throw new Error('Stage 4B3 publication is disabled');
    if (typeof caseId !== 'string' || !UUID.test(caseId)) throw new Error('Invalid audio case ID');
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' ||
        !r2 || typeof r2.headObject !== 'function') throw new Error('Missing trusted publisher dependencies');

    // Availability/integrity preflight WITHOUT a long-lived DB row lock.
    const pre = await pool.query(SNAPSHOT,[caseId]);
    if (pre.rowCount !== 1) throw new Error('Audio case unavailable');
    const candidate = validate(pre.rows[0],caseId);
    const head = await r2.headObject({kind:'reels',key:candidate.object_key});
    if (Number(head.ContentLength) !== Number(candidate.size_bytes) ||
        head.ContentType !== 'video/mp4') throw new Error('Private R2 rendition does not match approved metadata');

    const client=await pool.connect();
    let began=false,commitAttempted=false,committed=false,originalError;
    try {
        await client.query('BEGIN');began=true;
        await client.query("SET LOCAL lock_timeout = '2500ms'");
        await client.query("SET LOCAL statement_timeout = '20000ms'");
        const locked=await client.query(`${SNAPSHOT} FOR UPDATE OF c,r,source,muted`,[caseId]);
        if (locked.rowCount!==1) throw new Error('Case disappeared during publication');
        const current=validate(locked.rows[0],caseId);
        if (!sameSnapshot(candidate,current)) throw new Error('Media object changed after R2 verification');
        const scan=await client.query(CLEAR_SCAN,[current.muted_video_media_id]);
        if (scan.rowCount!==1) throw new Error('Genuine completed and clear media scan required');
        const reviewed=await client.query(LAST_REVIEW,[current.muted_video_media_id]);
        if (reviewed.rowCount!==1 || reviewed.rows[0].decision!=='approve' ||
            !UUID.test(reviewed.rows[0].reviewer_account_id))
            throw new Error('Human moderator approval record required');

        // Both statements and the audit event commit together: never expose a
        // switched pointer without setting the corresponding permanent hold.
        const swapped=await client.query(`/* stage4b3-swap */
          UPDATE public.reels SET video_media_id=$2::uuid
          WHERE id=$1::uuid AND video_media_id=$3::uuid
            AND account_id=$4::uuid AND deleted_at IS NULL RETURNING id`,
          [current.reel_id,current.muted_video_media_id,current.source_video_media_id,current.owner_account_id]);
        if (swapped.rowCount!==1) throw new Error('Original Reel was concurrently changed');
        const updated=await client.query(`/* stage4b3-case-mutated */
          UPDATE public.basubasa_reel_audio_cases
          SET status='muted',muted_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE id=$1::uuid AND status='rendered' AND reel_id=$2::uuid
            AND source_video_media_id=$3::uuid AND muted_video_media_id=$4::uuid
          RETURNING id`,
          [caseId,current.reel_id,current.source_video_media_id,current.muted_video_media_id]);
        if(updated.rowCount!==1) throw new Error('Copyright case changed during publication');
        await client.query(`/* stage4b3-audit */
          INSERT INTO public.basubasa_reel_audio_events(case_id,action,note)
          VALUES($1::uuid,'muted','Reviewed, audio-free Reel rendition promoted atomically')`,[caseId]);
        // A failed COMMIT acknowledgement is an uncertain boundary. Never
        // issue ROLLBACK or retry the promotion after attempting COMMIT.
        commitAttempted=true;
        await client.query('COMMIT');
        committed=true;
        return {caseId,reelId:current.reel_id,sourceMediaId:current.source_video_media_id,
            mutedMediaId:current.muted_video_media_id,status:'muted',sourceRetained:true};
    } catch(error){
        originalError=error;
        throw error;
    } finally {
        let rollbackError;
        if(began&&!committed&&!commitAttempted){
            try { await client.query('ROLLBACK'); }
            catch(error) { rollbackError=error; }
        }
        // A failed BEGIN, failed rollback, or uncertain COMMIT must discard
        // the connection. A confirmed rollback may safely return it to the pool.
        const discard=rollbackError||(!committed&&(!began||commitAttempted)?originalError:undefined);
        try { client.release(discard); }
        catch(releaseError) { if(!originalError&&!rollbackError) throw releaseError; }
        if(rollbackError&&!originalError){
            const error=new Error('Muted Reel publication rollback failed',{cause:rollbackError});
            error.code='REEL_AUDIO_PUBLICATION_ROLLBACK_FAILED';
            throw error;
        }
    }
}
module.exports={enabled,validate,sameSnapshot,publishApprovedMutedReel,SNAPSHOT,CLEAR_SCAN,LAST_REVIEW};
