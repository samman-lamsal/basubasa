'use strict';

// Stage 4B4B: an internal, single-case workflow coordinator for TEST/STAGING.
// No scheduler, CLI, HTTP route, production activation or media publication on import.
// A human moderator must still approve a genuinely scanned muted rendition.
const {prepareMutedRendition} = require('./reelAudioPrivateRendition');
const {publishApprovedMutedReel} = require('./reelAudioPublication');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCK_SQL = '/* stage4b4b-lock */ SELECT pg_try_advisory_lock(414144,hashtext($1::text)) AS acquired';
const UNLOCK_SQL = '/* stage4b4b-unlock */ SELECT pg_advisory_unlock(414144,hashtext($1::text)) AS released';
const STATE_SQL = `/* stage4b4b-state */
 SELECT c.id,c.status,c.source_video_media_id,c.muted_video_media_id,
        c.owner_account_id,c.reel_id,
        r.account_id AS reel_owner_id,r.video_media_id,r.deleted_at AS reel_deleted_at
 FROM public.basubasa_reel_audio_cases c
 JOIN public.reels r ON r.id=c.reel_id
 WHERE c.id=$1::uuid`;

function available(phase, env=process.env) {
    if (env.NODE_ENV !== 'test' ||
        env.BASUBASA_REEL_AUDIO_STAGE4B4B_WORKFLOW_ENABLED !== '1' ||
        env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED !== '1') return false;
    if (phase === 'prepare') return env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED === '1';
    if (phase === 'publish') return env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED === '1' &&
        env.BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED === '1';
    return false;
}

function assertCaseReady(row, caseId, phase) {
    if (!row || row.id !== caseId || !UUID.test(row.reel_id) ||
        row.reel_deleted_at !== null || row.owner_account_id !== row.reel_owner_id ||
        row.video_media_id !== row.source_video_media_id)
        throw new Error('Audio rights case or public Reel source is stale');
    if (phase === 'prepare') {
        if (row.status !== 'mute_queued' || row.muted_video_media_id !== null)
            throw new Error('Audio case is not queued for private preparation');
    } else if (phase === 'publish') {
        if (row.status !== 'rendered' || !UUID.test(row.muted_video_media_id) ||
            row.source_video_media_id === row.muted_video_media_id)
            throw new Error('Audio case is not ready for independently reviewed publication');
    } else throw new Error('Unsupported workflow action');
    return row;
}

async function runAudioWorkflowStep({caseId,phase,pool,r2,uploadVerified,cleanupUnreferenced,handlers}={}) {
    // Hard separation from production. Require several explicit test-only flags.
    if (!available(phase)) throw new Error('Reel audio coordinator is disabled');
    if (typeof caseId !== 'string' || !UUID.test(caseId)) throw new Error('Invalid case ID');
    if (!pool || typeof pool.connect !== 'function' || !r2)
        throw new Error('Missing trusted backend dependencies');
    // Handler injection exists solely for offline mocks, not application routes.
    if (handlers && (typeof handlers.prepare !== 'function' || typeof handlers.publish !== 'function'))
        throw new Error('Invalid internal test handlers');

    const client = await pool.connect();
    let acquired = false;
    let discardConnection = false;
    try {
        const lock = await client.query(LOCK_SQL,[caseId]);
        if (lock.rowCount !== 1 || lock.rows[0]?.acquired !== true)
            throw new Error('Audio case worker already processing this case');
        acquired = true;
        const snapshot = await client.query(STATE_SQL,[caseId]);
        if (snapshot.rowCount !== 1) throw new Error('Audio case unavailable');
        assertCaseReady(snapshot.rows[0],caseId,phase);
        if (phase === 'prepare') {
            const fn = handlers?.prepare || prepareMutedRendition;
            if (typeof uploadVerified !== 'function' || typeof cleanupUnreferenced !== 'function')
                throw new Error('Missing verified private upload dependencies');
            return await fn({caseId,pool,r2,uploadVerified,cleanupUnreferenced});
        }
        const fn = handlers?.publish || publishApprovedMutedReel;
        return await fn({caseId,pool,r2});
    } finally {
        if (acquired) {
            try {
                const unlocked = await client.query(UNLOCK_SQL,[caseId]);
                if (unlocked.rowCount !== 1 || unlocked.rows[0]?.released !== true)
                    discardConnection = true;
            } catch (_) { discardConnection = true; }
        }
        // If a session-level advisory lock was not confirmed released,
        // destroy this connection so it cannot leak the lock into the pool.
        client.release(discardConnection ? new Error('Failed to release audio case lock') : undefined);
    }
}

module.exports={available,assertCaseReady,runAudioWorkflowStep,LOCK_SQL,UNLOCK_SQL,STATE_SQL};
