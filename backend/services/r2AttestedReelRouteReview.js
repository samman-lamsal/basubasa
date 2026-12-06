'use strict';
// REVIEW ONLY. Source-closed Reel pair route. No environment variable can
// enable this code; activation requires a separate accepted source change.
// No R2 write, journal reservation or deletion is allowed by this adapter
// unless the caller has separately passed its release gate.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const boundedFileSnapshot = require('./boundedFileSnapshot');
const {createAttestedReelPair} = require('../../review_proposals/r2AttestedReelPairAttachment_REVIEW_ONLY.cjs');
const RELEASE_APPROVED_IN_SOURCE = false; // DO NOT CHANGE in review.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isEnabledFor({cloudFirst,accountId,accountType}={}) {
    return RELEASE_APPROVED_IN_SOURCE &&
        process.env.BASUBASA_ATTESTED_REEL_WRITERS === 'enabled' &&
        cloudFirst === true && UUID.test(accountId || '') &&
        (accountType === 'normal' || accountType === 'anonymous');
}
function refuse() {
    const err = new Error('Invalid attested Reel route input');
    err.code = 'R2_REEL_ROUTE_INVALID';
    throw err;
}
function validDimension(n){return Number.isInteger(n) && n>0 && n<=8192;}
async function hashFinalOutput(filePath,expectedSize,maxBytes){
    if(typeof filePath!=='string' || !filePath || !Number.isSafeInteger(expectedSize) ||
        expectedSize<1 || expectedSize>maxBytes) refuse();
    let handle;
    try {
        handle=await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat=await handle.stat();
        if(!stat.isFile() || stat.size!==expectedSize) refuse();
        const bytes=await boundedFileSnapshot(handle,expectedSize,maxBytes);
        if(bytes.length!==expectedSize) refuse();
        return crypto.createHash('sha256').update(bytes).digest('hex');
    } finally {if(handle) await handle.close();}
}

// Caller MUST obtain videoProbe from the FINAL transcoded MP4, after any
// oversize-reencoding, and thumbnailProbe from the final generated WebP.
// Neither probe may originate from multipart form fields.
// The attested coordinator then independently hashes the exact snapshotted
// bytes submitted to the create-only PUT (not a mutable file pathname).
async function reviewAttach({pool,journal,r2,authenticatedAccountId,
    authenticatedAccountType,authenticatedSessionId,authenticatedAuthVersion,reelId,videoMediaId,thumbnailMediaId,
    videoOutputPath,thumbnailOutputPath,videoSizeBytes,thumbnailSizeBytes,
    videoProbe,thumbnailProbe,durationMs,insertReelAndRightsInTransaction,
    coordinator=createAttestedReelPair}) {
    if(typeof authenticatedSessionId!=='string' || !UUID.test(authenticatedSessionId) ||
        !Number.isSafeInteger(authenticatedAuthVersion) || authenticatedAuthVersion<0 ||
        authenticatedAuthVersion>2147483647 ||
        !UUID.test(authenticatedAccountId||'') || !UUID.test(reelId||'') ||
        !UUID.test(videoMediaId||'') || !UUID.test(thumbnailMediaId||'') ||
        new Set([reelId,videoMediaId,thumbnailMediaId]).size!==3 ||
        !['normal','anonymous'].includes(authenticatedAccountType) ||
        !pool || typeof pool.connect!=='function' || !r2 ||
        typeof r2.uploadBuffer!=='function' || typeof r2.headObject!=='function' ||
        typeof r2.getObject!=='function' ||
        !journal || typeof journal.confirmAttachedInTransaction!=='function' ||
        typeof insertReelAndRightsInTransaction!=='function' ||
        !videoProbe || !thumbnailProbe || !validDimension(videoProbe.width) ||
        !validDimension(videoProbe.height) || !validDimension(thumbnailProbe.width) ||
        !validDimension(thumbnailProbe.height) ||
        !Number.isInteger(durationMs) || durationMs<1 || durationMs>60000 ||
        !Number.isFinite(videoProbe.duration) ||
        Math.abs(videoProbe.duration*1000-durationMs)>1) refuse();
    // Both sources are checked before either journal reservation or R2 PUT.
    const videoHash=await hashFinalOutput(videoOutputPath,videoSizeBytes,49_999_999);
    const thumbnailHash=await hashFinalOutput(thumbnailOutputPath,thumbnailSizeBytes,20_000_000);
    const video={attemptId:crypto.randomUUID(),mediaId:videoMediaId,
        ownerAccountId:authenticatedAccountId,kind:'reels',
        key:`reels/videos/${videoMediaId}.mp4`,contentType:'video/mp4',
        filePath:videoOutputPath,expectedBytes:videoSizeBytes,expectedSha256:videoHash};
    const thumbnail={attemptId:crypto.randomUUID(),mediaId:thumbnailMediaId,
        ownerAccountId:authenticatedAccountId,kind:'reels',
        key:`reels/thumbnails/${thumbnailMediaId}.webp`,contentType:'image/webp',
        filePath:thumbnailOutputPath,expectedBytes:thumbnailSizeBytes,expectedSha256:thumbnailHash};
    // The reviewed assembly supplies the dedicated worker journal explicitly.
    // Never infer journal privileges from a caller's (possibly web) pool.
    return coordinator({pool,journal,r2,
        authenticatedAccountId,authenticatedAccountType,authenticatedSessionId,authenticatedAuthVersion,reelId,video,thumbnail,
        durationMs,processedMetadata:{
            video:{width:videoProbe.width,height:videoProbe.height,durationMs,sha256:videoHash},
            thumbnail:{width:thumbnailProbe.width,height:thumbnailProbe.height,sha256:thumbnailHash}
        },insertReelAndRightsInTransaction});
}
module.exports={isEnabledFor,reviewAttach};
