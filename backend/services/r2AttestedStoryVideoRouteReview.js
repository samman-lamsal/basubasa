'use strict';
// REVIEW ONLY. The existing Story-video route may reference this adapter, but
// the source-level release latch stays closed. No environment flag can enable
// it. Story media must retain both independent upload-intent journals.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const boundedFileSnapshot = require('./boundedFileSnapshot');
const {createAttestedStoryVideo} = require('../../review_proposals/r2AttestedStoryVideoCompatibility_REVIEW_ONLY.cjs');
const RELEASE_APPROVED_IN_SOURCE = false; // DO NOT CHANGE during review.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_STORY_BYTES = 25 * 1024 * 1024;
function refuse() {
    const err = new Error('Invalid attested Story video route input');
    err.code = 'R2_STORY_VIDEO_ROUTE_INVALID';
    throw err;
}
function isEnabledFor({cloudFirst,accountId,accountType}={}) {
    return RELEASE_APPROVED_IN_SOURCE &&
        process.env.BASUBASA_ATTESTED_STORY_VIDEO_WRITERS === 'enabled' &&
        cloudFirst === true && UUID.test(accountId || '') &&
        accountType === 'normal';
}
// A hash over an immutable handle is the *preflight* evidence. The coordinator
// separately takes and verifies its own snapshot of the bytes actually PUT.
async function hashFinalMp4(filePath,expectedSize) {
    if (typeof filePath !== 'string' || !filePath ||
        !Number.isSafeInteger(expectedSize) || expectedSize < 100 ||
        expectedSize >= MAX_STORY_BYTES) refuse();
    let handle;
    try {
        handle = await fs.open(filePath,constants.O_RDONLY | constants.O_NOFOLLOW);
        const stats = await handle.stat();
        if (!stats.isFile() || stats.size !== expectedSize) refuse();
        const snapshot = await boundedFileSnapshot(handle,expectedSize,MAX_STORY_BYTES);
        if (snapshot.length !== expectedSize) refuse();
        return crypto.createHash('sha256').update(snapshot).digest('hex');
    } finally {
        if (handle) await handle.close();
    }
}
async function reviewAttach({pool,journal,r2,authenticatedAccountId,
    authenticatedAccountType,authenticatedSessionId,authenticatedAuthVersion,mediaId,outputPath,sizeBytes,processedProbe,
    durationMs,coordinator=createAttestedStoryVideo}) {
    if (typeof authenticatedSessionId !== 'string' || !UUID.test(authenticatedSessionId) ||
        !Number.isSafeInteger(authenticatedAuthVersion) || authenticatedAuthVersion < 0 ||
        authenticatedAuthVersion > 2147483647 ||
        !UUID.test(authenticatedAccountId || '') || !UUID.test(mediaId || '') ||
        authenticatedAccountType !== 'normal' ||
        !pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' ||
        !r2 || typeof r2.uploadBuffer !== 'function' || typeof r2.headObject !== 'function' ||
        typeof r2.getObject !== 'function' ||
        !journal || typeof journal.confirmAttachedInTransaction !== 'function' ||
        !processedProbe || processedProbe.codec !== 'h264' ||
        processedProbe.width !== 720 || processedProbe.height !== 1280 ||
        !Number.isInteger(durationMs) || durationMs < 1 || durationMs > 30000 ||
        !Number.isFinite(processedProbe.duration) || processedProbe.duration <= 0 ||
        Math.abs(processedProbe.duration * 1000 - durationMs) > 1) refuse();
    const expectedSha256 = await hashFinalMp4(outputPath,sizeBytes);
    const attempt = {
        attemptId:crypto.randomUUID(),mediaId,
        ownerAccountId:authenticatedAccountId,kind:'reels',
        key:`reels/videos/${mediaId}.mp4`,contentType:'video/mp4',
        filePath:outputPath,expectedBytes:sizeBytes,expectedSha256
    };
    // Journal authority must be supplied by the dedicated worker assembly.
    // A web pool is never an implicit journal writer.
    return coordinator({pool,journal,r2,attempt,
        authenticatedAccountId,authenticatedAccountType,authenticatedSessionId,authenticatedAuthVersion,
        processedMetadata:{width:processedProbe.width,height:processedProbe.height,
            durationMs,codec:processedProbe.codec,bytes:sizeBytes,sha256:expectedSha256}});
}
module.exports={isEnabledFor,reviewAttach};
