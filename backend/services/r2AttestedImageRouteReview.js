'use strict';
// REVIEW ONLY — the active media router may reference this adapter, but its
// release latch remains CLOSED. Environment variables cannot enable it.
// Acceptance required before considering cutover: complete image/avatar writer
// inventory, R2 object identity, privileged journal grants, source-integrity
// checks, rollback, and separately authorized staging deployment.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const {createAttestedImageMedia} = require('../../review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs');
const {isWorkerBoundImageJournal} = require('../../review_proposals/r2ImageJournalRoleBoundary_REVIEW_ONLY.cjs');
const {MAX_SCANNABLE_IMAGE_BYTES} = require('./imageSafetyLimits');

const RELEASE_APPROVED_IN_SOURCE = false; // DO NOT CHANGE as part of review.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isEnabledFor({cloudFirst, accountId, accountType} = {}) {
    return RELEASE_APPROVED_IN_SOURCE &&
        process.env.BASUBASA_ATTESTED_IMAGE_WRITERS === 'enabled' &&
        cloudFirst === true &&
        typeof accountId === 'string' &&
        (accountType === 'normal' || accountType === 'anonymous');
}

async function readHashNoFollow(filePath, expectedSize) {
    if (typeof filePath !== 'string' || !filePath ||
        !Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_SCANNABLE_IMAGE_BYTES) {
        throw new Error('Invalid attested upload source');
    }
    let h;
    try {
        h = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
        const st = await h.stat();
        if (!st.isFile() || st.size !== expectedSize) throw new Error('Attested upload source changed');
        const data = await h.readFile();
        if (data.length !== expectedSize) throw new Error('Attested upload source truncated');
        // Coordinator performs a second integrity check against the exact bytes
        // it actually transmits. This first hash does NOT reserve an R2 key.
        return crypto.createHash('sha256').update(data).digest('hex');
    } finally {
        if (h) await h.close();
    }
}

async function reviewAttach({workerBoundary, r2, authenticatedAccountId, authenticatedAuthVersion, authenticatedSessionId,
    authenticatedAccountType, purpose, mediaId, filePath, objectKey,
    sizeBytes, width, height, coordinator = createAttestedImageMedia}) {
    // Validation before reading a file, reserving a key, or contacting storage.
    if ((purpose !== 'post_image' && purpose !== 'avatar') ||
        (purpose === 'avatar' && authenticatedAccountType !== 'normal') ||
        typeof authenticatedAccountId !== 'string' || !authenticatedAccountId ||
        typeof authenticatedSessionId !== 'string' || !UUID.test(authenticatedSessionId) ||
        !Number.isSafeInteger(authenticatedAuthVersion) || authenticatedAuthVersion < 0 ||
        typeof mediaId !== 'string' || !mediaId) {
        throw new Error('Invalid attested image route request');
    }
    // Never grant ordinary web SQL credentials journal INSERT/UPDATE capabilities.
    // Explicit restricted journal adapter MUST be supplied by separately
    // accepted worker credentials; failing closed prevents unsafe activation.
    if (!isWorkerBoundImageJournal(workerBoundary) ||
        ['reserve','markPossiblyWritten','markVerified','markNeedsReconciliation',
         'confirmAttachedInTransaction'].some(k => typeof workerBoundary.journal[k] !== 'function') ||
        !r2 || typeof r2.uploadBuffer !== 'function' ||
        typeof r2.headObject !== 'function' || typeof r2.getObject !== 'function') {
        throw new Error('Attested image dependencies missing');
    }
    const expectedKey = `${purpose === 'avatar' ? 'avatars' : 'posts/images'}/${mediaId}.webp`;
    if (objectKey !== expectedKey || !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 1 || sizeBytes > MAX_SCANNABLE_IMAGE_BYTES || !Number.isInteger(width) ||
        !Number.isInteger(height) || width < 1 || height < 1) {
        throw new Error('Invalid attested image dimensions or object identity');
    }
    const expectedSha256 = await readHashNoFollow(filePath,sizeBytes);
    const attempt = {
        attemptId: crypto.randomUUID(), mediaId,
        ownerAccountId: authenticatedAccountId,
        kind:'images', key:objectKey, filePath,
        contentType:'image/webp', expectedBytes:sizeBytes, expectedSha256
    };
    // The restricted pool MUST service BOTH the journal transitions and the
    // media insert + journal-attach transaction. Never pass the web DB pool.
    return coordinator({pool:workerBoundary.pool, journal:workerBoundary.journal, r2, attempt,
        authenticatedAccountId,authenticatedAccountType,authenticatedAuthVersion,authenticatedSessionId,purpose,width,height});
}
module.exports = {isEnabledFor, reviewAttach};
