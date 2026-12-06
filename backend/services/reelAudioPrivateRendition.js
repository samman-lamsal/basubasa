'use strict';

// STAGE 4B1: PRIVATE PREPARATION ONLY. Does not expose or publish this rendition.
// The existing safety worker must be taught to review prepared renditions before
// a separate publisher can switch the Reel's public media pointer.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {renderMutedReel, MAX_BYTES} = require('./reelAudioMute');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VIDEO_KEY = /^reels\/videos\/[0-9a-f-]{36}\.mp4$/i;
const CHUNK = 4 * 1024 * 1024;

// SOURCE-LEVEL RELEASE FENCE. The legacy private rendition uploader does not
// reserve its R2 key in the durable, cross-writer upload journal before PUT.
// No environment flag may re-enable unjournaled muted-rendition uploads.
// Review-only replacement: review_proposals/r2AttestedMutedRendition_REVIEW_ONLY.cjs
const MUTED_RENDITION_JOURNAL_RELEASE_APPROVED_IN_SOURCE = false;

function assertUuid(value) {
    if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid case ID');
}

async function downloadPrivateR2({r2, key, expectedSize, destination}) {
    if (!r2 || typeof r2.getObjectStream !== 'function' || !VIDEO_KEY.test(key))
        throw new Error('Invalid private R2 video source');
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 16 || expectedSize >= MAX_BYTES)
        throw new Error('Invalid original size');
    const handle = await fs.open(destination,'wx',0o600);
    try {
        for (let start = 0; start < expectedSize; start += CHUNK) {
            const end = Math.min(start + CHUNK, expectedSize) - 1;
            const response = await r2.getObjectStream({kind:'reels',key,range:`bytes=${start}-${end}`});
            if (response.ContentRange !== `bytes ${start}-${end}/${expectedSize}` ||
                Number(response.ContentLength) !== (end-start+1) ||
                !response.Body || typeof response.Body[Symbol.asyncIterator] !== 'function')
                throw new Error('Unexpected private R2 range response');
            let received=0;
            for await (const raw of response.Body) {
                const buf=Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                if (received + buf.length > end-start+1) throw new Error('Oversized R2 response');
                let offset=0;
                while (offset < buf.length) {
                    const written=await handle.write(buf,offset,buf.length-offset,start+received+offset);
                    if (written.bytesWritten <= 0) throw new Error('Private file write failed');
                    offset+=written.bytesWritten;
                }
                received+=buf.length;
            }
            if (received !== end-start+1) throw new Error('Incomplete R2 range');
        }
        const stat = await handle.stat();
        if (stat.size !== expectedSize) throw new Error('Downloaded video size mismatch');
    } finally { await handle.close(); }
    return destination;
}

function validateSnapshot(row, caseId) {
    if (!row || row.id !== caseId || row.status !== 'mute_queued' ||
        row.muted_video_media_id != null ||
        row.video_media_id !== row.source_video_media_id ||
        row.account_id !== row.owner_account_id || row.deleted_at !== null ||
        row.storage_provider !== 'r2' || row.media_status !== 'ready' ||
        row.media_deleted_at !== null || !VIDEO_KEY.test(row.object_key) ||
        !Number.isSafeInteger(Number(row.size_bytes)) ||
        Number(row.size_bytes) < 16 || Number(row.size_bytes) >= MAX_BYTES)
        throw new Error('Audio case/source is not eligible for a private rendition');
}

const SNAPSHOT_SQL = `SELECT c.id,c.status,c.reel_id,c.owner_account_id,c.source_video_media_id,c.muted_video_media_id,
 r.account_id,r.video_media_id,r.deleted_at,r.width,r.height,
 m.storage_provider,m.status AS media_status,m.deleted_at AS media_deleted_at,
 m.object_key,m.size_bytes
 FROM public.basubasa_reel_audio_cases c
 JOIN public.reels r ON r.id=c.reel_id
 JOIN public.media_assets m ON m.id=c.source_video_media_id
 WHERE c.id=$1`;

// Intended for a dedicated, single-case STAGING worker, never an HTTP upload.
async function prepareMutedRendition({caseId,pool,r2,uploadVerified,cleanupUnreferenced}) {
    if (process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED !== '1' ||
        process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED !== '1')
        throw new Error('Stage 4B preparation and delivery hold must both be explicitly enabled');
    if (!MUTED_RENDITION_JOURNAL_RELEASE_APPROVED_IN_SOURCE) {
        const error = new Error('Muted rendition requires accepted durable R2 journal and safety cutover');
        error.code = 'R2_MUTED_RENDITION_JOURNAL_UNACCEPTED';
        throw error;
    }
    assertUuid(caseId);
    if (!pool || !r2 || typeof uploadVerified !== 'function' ||
        typeof cleanupUnreferenced !== 'function') throw new Error('Missing private rendition dependencies');

    const snapshotResult=await pool.query(SNAPSHOT_SQL,[caseId]);
    if (snapshotResult.rowCount !== 1) throw new Error('Audio case unavailable');
    const src=snapshotResult.rows[0];
    validateSnapshot(src,caseId);

    const expectedSize=Number(src.size_bytes);
    const head=await r2.headObject({kind:'reels',key:src.object_key});
    if (Number(head.ContentLength) !== expectedSize) throw new Error('Original R2 object size changed');
    const renditionId=crypto.randomUUID();
    const key=`reels/videos/${renditionId}.mp4`;
    const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-mute-'));
    await fs.chmod(scratch,0o700);
    const sourcePath=path.join(scratch,'original.mp4');
    const outputPath=path.join(scratch,'muted.mp4');
    let uploadAttempted=false;
    try {
        await downloadPrivateR2({r2,key:src.object_key,expectedSize,destination:sourcePath});
        const render=await renderMutedReel(sourcePath,outputPath);
        if (!render.audioRemoved || !render.bytes || render.bytes >= MAX_BYTES)
            throw new Error('Muted MP4 verification failed');
        uploadAttempted=true;
        const upload=await uploadVerified({kind:'reels',key,filePath:outputPath,contentType:'video/mp4'});
        if (upload.provider !== 'r2' || upload.key !== key || upload.sizeBytes !== render.bytes)
            throw new Error('Replacement upload verification failed');

        const client=await pool.connect();
        let committed=false;
        try {
            await client.query('BEGIN');
            await client.query("SET LOCAL lock_timeout = '2500ms'");
            const current=await client.query(`${SNAPSHOT_SQL} FOR UPDATE OF c,r`,[caseId]);
            if (current.rowCount !== 1) throw new Error('Audio case was removed during rendering');
            validateSnapshot(current.rows[0],caseId);
            if (current.rows[0].object_key !== src.object_key ||
                Number(current.rows[0].size_bytes) !== expectedSize)
                throw new Error('Source changed during rendering');

            await client.query(`INSERT INTO public.media_assets
              (id,owner_account_id,storage_provider,object_key,media_type,purpose,
               mime_type,size_bytes,width,height,status)
              VALUES ($1,$2,'r2',$3,'video','reel','video/mp4',$4,$5,$6,'ready')`,
              [renditionId,src.owner_account_id,key,render.bytes,src.width,src.height]);
            // Do not forge an approval or completed AI review. Standard moderation
            // must process this queued job after the eligibility worker is extended.
            await client.query(`INSERT INTO public.media_safety_jobs
              (media_id,status,attempts,next_attempt_at,result_summary)
              VALUES ($1,'queued',0,NOW(),'{}'::jsonb)
              ON CONFLICT (media_id) DO NOTHING`,[renditionId]);
            const safetyJob=await client.query(`SELECT status FROM public.media_safety_jobs WHERE media_id=$1`,[renditionId]);
            if(safetyJob.rowCount!==1 || safetyJob.rows[0].status!=='queued')
                throw new Error('Safety review queue was not created');
            const updated=await client.query(`UPDATE public.basubasa_reel_audio_cases
              SET muted_video_media_id=$2,status='rendered',updated_at=clock_timestamp()
              WHERE id=$1 AND status='mute_queued' AND muted_video_media_id IS NULL
              RETURNING id`,[caseId,renditionId]);
            if (updated.rowCount !== 1) throw new Error('Case changed during rendition commit');
            await client.query(`INSERT INTO public.basubasa_reel_audio_events
              (case_id,action,note) VALUES($1,'rendered','Private muted rendition prepared; awaiting safety approval')`,[caseId]);
            await client.query('COMMIT');
            committed=true;
        } catch(err) {
            if (!committed) await client.query('ROLLBACK').catch(()=>{});
            throw err;
        } finally {client.release();}
        return {caseId,renditionId,status:'rendered',publiclyReleased:false};
    } catch(e) {
        if (uploadAttempted) {
            try {await cleanupUnreferenced([{mediaId:renditionId,kind:'reels',key}]);}
            catch (_) { /* never mask failure; retained private orphan reconciled later */ }
        }
        throw e;
    } finally {
        await fs.rm(scratch,{recursive:true,force:true}).catch(()=>{});
    }
}
module.exports={downloadPrivateR2,validateSnapshot,prepareMutedRendition,SNAPSHOT_SQL};
