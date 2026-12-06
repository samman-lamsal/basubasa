"use strict";

const crypto = require("node:crypto");
const { STATES, change } = require("./mediaDeletionLeaseProtocol");
const { validateCleanupTarget } = require("./mediaCleanupStorage");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_RETRY_ATTEMPTS = 8;
const MAX_RETRY_MINUTES = 1440; // 24 hours
const BASE_RETRY_MINUTES = 5;

function isMissingR2(error) {
    return error?.$metadata?.httpStatusCode === 404 ||
           error?.statusCode === 404 ||
           error?.code === "NotFound" ||
           error?.name === "NotFound";
}

function calculateRetryMinutes(attempts) {
    const n = Math.max(0, Math.min(Number(attempts) || 0, MAX_RETRY_ATTEMPTS));
    return Math.min(MAX_RETRY_MINUTES, BASE_RETRY_MINUTES * Math.pow(2, n));
}

function createSealedLease({ mediaId, storageProvider, objectKey, now = Date.now() }) {
    if (!UUID_REGEX.test(mediaId || "")) {
        const error = new Error("ValidMediaIdRequired");
        error.code = "INVALID_MEDIA_ID";
        throw error;
    }
    if (!["r2", "local"].includes(storageProvider)) {
        const error = new Error("UnsupportedStorageProvider");
        error.code = "UNSUPPORTED_STORAGE_PROVIDER";
        throw error;
    }
    if (typeof objectKey !== "string" || objectKey.trim().length === 0) {
        const error = new Error("ValidObjectKeyRequired");
        error.code = "INVALID_OBJECT_KEY";
        throw error;
    }

    return Object.freeze({
        mediaId,
        storageProvider,
        objectKey,
        state: STATES.SEALED,
        token: null,
        sealedAt: now,
        lastTransitionAt: now
    });
}

async function verifyHoldAwareDeletionEligibility(client, mediaId) {
    if (!UUID_REGEX.test(mediaId || "")) {
        return { eligible: false, reason: "INVALID_MEDIA_ID" };
    }

    const safe = await client.query(`
        SELECT
            (
                SELECT COUNT(*)::int
                FROM media_assets x
                WHERE x.storage_provider = m.storage_provider
                  AND x.object_key = m.object_key
            ) AS object_owners,

            EXISTS (
                SELECT 1 FROM posts p
                WHERE p.media_id = m.id
                  AND p.deleted_at IS NULL
                  AND (
                      p.expires_at IS NULL
                      OR p.expires_at > NOW()
                  )
            ) AS live_post,

            EXISTS (
                SELECT 1 FROM reels r
                WHERE r.deleted_at IS NULL
                  AND (
                      r.video_media_id = m.id
                      OR r.thumbnail_media_id = m.id
                  )
            ) AS live_reel,

            EXISTS (
                SELECT 1 FROM stories s
                WHERE s.media_id = m.id
                  AND s.deleted_at IS NULL
                  AND (s.expires_at > NOW() OR EXISTS (
                      SELECT 1 FROM story_highlight_items shi
                      JOIN story_highlights sh ON sh.id = shi.highlight_id
                      WHERE shi.story_id = s.id AND sh.deleted_at IS NULL
                  ))
            ) AS live_story_or_highlight,

            EXISTS (
                SELECT 1 FROM stories s
                WHERE s.media_id = m.id
                  AND GREATEST(s.created_at, s.expires_at,
                        COALESCE(s.deleted_at, s.created_at))
                      > NOW() - INTERVAL '30 days'
            ) AS recent_story,

            EXISTS (
                SELECT 1 FROM public.media_delivery_reviews r
                WHERE r.media_id = m.id
                  AND r.created_at > NOW() - INTERVAL '30 days'
            ) AS recent_human_review,

            EXISTS (
                SELECT 1 FROM normal_profiles n
                WHERE n.avatar_media_id = m.id
            ) AS live_avatar,

            EXISTS (
                SELECT 1
                FROM media_safety_legacy_local_allowlist l
                WHERE l.media_id = m.id
            ) AS legacy_protected,

            EXISTS (
                SELECT 1 FROM media_safety_jobs s
                WHERE s.media_id = m.id
                  AND s.status IN (
                      'queued',
                      'processing',
                      'error',
                      'review'
                  )
                AND NOT (
                    s.status = 'review'
                    AND m.purpose = 'story'
                    AND m.media_type = 'video'
                    AND m.public_delivery_status IN ('approved', 'rejected', 'revoked')
                    AND (
                        SELECT r.decision FROM public.media_delivery_reviews r
                        WHERE r.media_id = m.id
                        ORDER BY r.created_at DESC, r.id DESC LIMIT 1
                    ) = CASE m.public_delivery_status
                          WHEN 'approved' THEN 'approve'
                          WHEN 'rejected' THEN 'reject'
                          WHEN 'revoked' THEN 'revoke'
                        END
                )
            ) AS unresolved_moderation,

            EXISTS (
                SELECT 1
                FROM basubasa_media_cleanup_holds h
                WHERE h.media_id = m.id
                  AND (
                      h.expires_at IS NULL
                      OR h.expires_at > NOW()
                  )
            ) AS active_hold,

            EXISTS (
                SELECT 1
                FROM public.basubasa_copyright_cases c
                WHERE c.media_id = m.id
                   OR c.secondary_media_id = m.id
            ) AS copyright_evidence,

            EXISTS (
                SELECT 1
                FROM public.basubasa_reel_audio_cases c
                WHERE c.source_video_media_id = m.id
                   OR c.muted_video_media_id = m.id
            ) AS audio_evidence,

            EXISTS (
                SELECT 1
                FROM public.basubasa_story_reports r
                WHERE r.media_id = m.id
                   OR EXISTS (
                       SELECT 1 FROM public.stories s
                       WHERE s.id = r.story_id AND s.media_id = m.id
                   )
            ) AS story_report_evidence

        FROM media_assets m
        WHERE m.id = $1
    `, [mediaId]);

    const check = safe.rows[0];

    if (!check) {
        return { eligible: false, reason: "MISSING_MEDIA" };
    }

    if (
        check.object_owners !== 1 ||
        check.live_post ||
        check.live_reel ||
        check.live_story_or_highlight ||
        check.recent_story ||
        check.recent_human_review ||
        check.live_avatar ||
        check.legacy_protected ||
        check.unresolved_moderation ||
        check.active_hold ||
        check.copyright_evidence ||
        check.audio_evidence ||
        check.story_report_evidence
    ) {
        return { eligible: false, reason: "PROTECTED", details: check };
    }

    return { eligible: true, details: check };
}

async function executeHoldAwareR2Deletion({
    media,
    lease,
    leaseToken,
    storageAdapter,
    expectedETag = null,
    now = Date.now()
}) {
    if (!lease || typeof lease !== "object") {
        const error = new Error("PhysicalDeletionRequiresAcceptedLeaseProtocol");
        error.code = "MEDIA_LEASE_PROTOCOL_UNACCEPTED";
        throw error;
    }

    if (!UUID_REGEX.test(leaseToken || "")) {
        const error = new Error("ValidLeaseTokenRequired");
        error.code = "INVALID_LEASE_TOKEN";
        throw error;
    }

    if (!storageAdapter || typeof storageAdapter.headObject !== "function" || typeof storageAdapter.deleteObject !== "function") {
        const error = new Error("ValidStorageAdapterRequired");
        error.code = "STORAGE_ADAPTER_REQUIRED";
        throw error;
    }

    // Independent emergency kill switch
    if (process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE !== "1") {
        const error = new Error("PhysicalDeletionDisabled");
        error.code = "PHYSICAL_DELETION_DISABLED";
        throw error;
    }

    const target = validateCleanupTarget(media);
    if (target.provider !== "r2") {
        const error = new Error("HoldAwareR2DeletionRequiresR2Provider");
        error.code = "UNSUPPORTED_STORAGE_PROVIDER";
        throw error;
    }

    // Lease state transition: SEALED -> DELETING
    let activeLease = change(lease, "BEGIN_DELETE", { token: leaseToken, now });

    // Step 1: Pre-deletion verification via headObject
    let remote;
    try {
        remote = await storageAdapter.headObject({
            kind: target.bucketKind,
            key: target.key
        });
    } catch (error) {
        if (isMissingR2(error)) {
            activeLease = change(activeLease, "MARK_DELETED", {
                token: leaseToken,
                now,
                objectAbsentVerified: true
            });
            const receipt = Object.freeze({
                mediaId: media.id || media.media_id,
                storageProvider: "r2",
                bucketKind: target.bucketKind,
                objectKey: target.key,
                sizeBytes: target.sizeBytes,
                etag: null,
                deletedAt: new Date(now).toISOString(),
                confirmedAbsent: true,
                outcome: "ALREADY_ABSENT",
                leaseToken
            });
            return {
                outcome: "ALREADY_ABSENT",
                confirmedAbsent: true,
                receipt,
                finalLease: activeLease
            };
        }
        activeLease = change(activeLease, "DELETE_IO_FAILED", { token: leaseToken, now });
        throw error;
    }

    // Verify object size matches canonical metadata
    if (Number(remote.ContentLength) !== target.sizeBytes) {
        activeLease = change(activeLease, "RECOVER_AMBIGUOUS", { token: leaseToken, now });
        const error = new Error("R2ObjectSizeMismatch");
        error.code = "R2_OBJECT_SIZE_MISMATCH";
        error.lease = activeLease;
        throw error;
    }

    // Verify ETag matches expected snapshot if supplied
    if (expectedETag && remote.ETag && remote.ETag !== expectedETag) {
        activeLease = change(activeLease, "RECOVER_AMBIGUOUS", { token: leaseToken, now });
        const error = new Error("R2ObjectETagMismatch");
        error.code = "R2_OBJECT_ETAG_MISMATCH";
        error.lease = activeLease;
        throw error;
    }

    // Step 2: Destructive deletion call
    try {
        await storageAdapter.deleteObject({
            kind: target.bucketKind,
            key: target.key
        });
    } catch (error) {
        activeLease = change(activeLease, "DELETE_IO_FAILED", { token: leaseToken, now });
        error.lease = activeLease;
        throw error;
    }

    // Step 3: Post-deletion absence verification via confirmation headObject
    try {
        await storageAdapter.headObject({
            kind: target.bucketKind,
            key: target.key
        });
    } catch (error) {
        if (isMissingR2(error)) {
            // CONFIRMED ABSENT!
            activeLease = change(activeLease, "MARK_DELETED", {
                token: leaseToken,
                now,
                objectAbsentVerified: true
            });
            const receipt = Object.freeze({
                mediaId: media.id || media.media_id,
                storageProvider: "r2",
                bucketKind: target.bucketKind,
                objectKey: target.key,
                sizeBytes: target.sizeBytes,
                etag: remote.ETag || null,
                deletedAt: new Date(now).toISOString(),
                confirmedAbsent: true,
                outcome: "REMOVED",
                leaseToken
            });
            return {
                outcome: "REMOVED",
                confirmedAbsent: true,
                receipt,
                finalLease: activeLease
            };
        }
        activeLease = change(activeLease, "RECOVER_AMBIGUOUS", { token: leaseToken, now });
        error.lease = activeLease;
        throw error;
    }

    // Object still returned 200 after deleteObject!
    activeLease = change(activeLease, "RECOVER_AMBIGUOUS", { token: leaseToken, now });
    const error = new Error("R2ObjectStillPresent");
    error.code = "R2_OBJECT_STILL_PRESENT";
    error.lease = activeLease;
    throw error;
}

async function createDurableSeal(client, { mediaId, storageProvider, objectKey, now = new Date() }) {
    if (!UUID_REGEX.test(mediaId || "")) {
        const error = new Error("ValidMediaIdRequired");
        error.code = "INVALID_MEDIA_ID";
        throw error;
    }
    if (!["r2", "local"].includes(storageProvider) ||
        typeof objectKey !== "string" || !objectKey.trim()) {
        const error = new Error("InvalidDurableSealStorageIdentity");
        error.code = "INVALID_STORAGE_IDENTITY";
        throw error;
    }

    // Missing schema, blocked transition, or a conflicting storage identity is
    // NEVER an excuse to return an in-memory lease as if it were persisted.
    const result = await client.query(`
        INSERT INTO public.basubasa_media_deletion_seals_v1
            (media_id, storage_provider, object_key, state, token, sealed_at, transition_at)
        VALUES ($1, $2, $3, 'sealed', NULL, $4, $4)
        ON CONFLICT (media_id) DO UPDATE
        SET state = 'sealed', token = NULL, transition_at = $4
        WHERE basubasa_media_deletion_seals_v1.state = 'sealed'
          AND basubasa_media_deletion_seals_v1.storage_provider = $2
          AND basubasa_media_deletion_seals_v1.object_key = $3
        RETURNING *
    `, [mediaId, storageProvider, objectKey, now]);

    const row = result.rows?.[0];
    if (result.rowCount !== 1 || !row || row.media_id !== mediaId ||
        row.storage_provider !== storageProvider || row.object_key !== objectKey ||
        row.state !== 'sealed' || row.token != null) {
        const error = new Error("DurableDeletionSealNotEstablished");
        error.code = "DURABLE_SEAL_NOT_ESTABLISHED";
        throw error;
    }
    return row;
}

async function coordinateEvidenceAdmission(client, mediaId, { evidenceType = "copyright", now = new Date() } = {}) {
    if (!UUID_REGEX.test(mediaId || "")) {
        const error = new Error("ValidMediaIdRequired");
        error.code = "INVALID_MEDIA_ID";
        throw error;
    }

    // Step 1: Read-only existence check on media_assets (requires only SELECT privilege;
    // concurrency locking is enforced on basubasa_media_deletion_seals_v1 in Step 2)
    const m = await client.query(`
        SELECT id, storage_provider, object_key, deleted_at FROM public.media_assets
        WHERE id = $1
    `, [mediaId]);

    if (m.rowCount !== 1) {
        const error = new Error("Referenced evidence media missing");
        error.code = "MEDIA_NOT_FOUND";
        throw error;
    }

    // Step 2: Check deletion seal if present
    const sealResult = await client.query(`
            SELECT media_id, storage_provider, object_key, state, token
            FROM public.basubasa_media_deletion_seals_v1
            WHERE media_id = $1 FOR UPDATE
        `, [mediaId]);

    if (sealResult.rowCount === 1) {
        const seal = sealResult.rows[0];
        if (seal.state === "sealed") {
            // Atomically quarantine the seal before storage I/O begins
            const changed=await client.query(`
                UPDATE public.basubasa_media_deletion_seals_v1
                SET state = 'quarantined',
                    transition_at = $2
                WHERE media_id = $1 AND state = 'sealed'
                RETURNING media_id
            `, [mediaId, now]);
            if(changed.rowCount!==1 || changed.rows[0]?.media_id!==mediaId)
                throw Object.assign(new Error('Evidence quarantine was not persisted'),{code:'EVIDENCE_QUARANTINE_MISSING'});
            return { admitted: true, preserved: false, physicalPreservationVerified:false, quarantined: true, sealState: "quarantined" };
        } else if (seal.state === "quarantined") {
            return { admitted: true, preserved: false, physicalPreservationVerified:false, quarantined: true, sealState: "quarantined" };
        } else if (["deleting", "deleted", "uncertain"].includes(seal.state)) {
            // Requirement 3: Ensure preservation reports can still be accepted
            // and recorded during a deleting or uncertain state. Never falsely
            // claim the underlying object was preserved.
            const changed=await client.query(`
                UPDATE public.basubasa_media_deletion_seals_v1
                SET preservation_unconfirmed = true,
                    late_evidence_noted_at = $2
                WHERE media_id = $1
             RETURNING media_id
            `, [mediaId, now]);
            if(changed.rowCount!==1 || changed.rows[0]?.media_id!==mediaId)
                throw Object.assign(new Error('Evidence uncertainty was not persisted'),{code:'EVIDENCE_UNCERTAINTY_MISSING'});

            return {
                admitted: true,
                preserved: false,
                physicalPreservationVerified: false,
                quarantined: false,
                sealState: seal.state,
                preservationStatus: "ADMITTED_PRESERVATION_UNCONFIRMED",
                warning: "Preservation report admitted and recorded, but physical object retention was not guaranteed during active or completed deletion"
            };
        }
    }

    const error = new Error("NoDurableDeletionSealForEvidenceAdmission");
    error.code = "DURABLE_SEAL_REQUIRED";
    throw error;
}

async function acquireDeletionLease(client, mediaId, { now = Date.now() } = {}) {
    if (!UUID_REGEX.test(mediaId || "")) {
        const error = new Error("ValidMediaIdRequired");
        error.code = "INVALID_MEDIA_ID";
        throw error;
    }

    const sealResult = await client.query(`
            SELECT media_id, storage_provider, object_key, state, token
            FROM public.basubasa_media_deletion_seals_v1
            WHERE media_id = $1 FOR UPDATE NOWAIT
        `, [mediaId]);

    if (sealResult.rowCount === 1) {
        const seal = sealResult.rows[0];
        if (seal.state === "quarantined") {
            const error = new Error("MediaQuarantinedByPreservationHold");
            error.code = "MEDIA_HOLD_PRESERVED";
            throw error;
        }
        if (seal.state === "uncertain") {
            const error = new Error("MediaDeletionUncertainState");
            error.code = "UNCERTAIN_DELETION_STATE";
            throw error;
        }
        if (seal.state === "deleting") {
            const error = new Error("MediaDeletionLeaseActive");
            error.code = "DELETION_LEASE_ACTIVE";
            throw error;
        }
        if (seal.state === "deleted") {
            return { outcome: "ALREADY_DELETED", state: "deleted" };
        }
    }

    // Never manufacture a deletion lease without a persisted, lockable seal.
    // Caller MUST hold an explicit transaction across the read, eligibility check,
    // claim UPDATE, and COMMIT. A single auto-commit query is insufficient.
    if (sealResult.rowCount !== 1 || sealResult.rows[0].state !== "sealed") {
        const error = new Error("DurableSealRequiredBeforeDeletionLease");
        error.code = "DURABLE_SEAL_REQUIRED";
        throw error;
    }

    // Step 2: Re-verify all hold and eligibility conditions under lock
    const eligibility = await verifyHoldAwareDeletionEligibility(client, mediaId);
    if (!eligibility.eligible) {
        // This is a transaction-bound state transition, NOT an exception path.
        // Throwing after UPDATE would cause the caller to ROLLBACK and erase
        // the quarantine. A successful caller must COMMIT this result and MUST
        // NOT perform object I/O: no lease token is issued.
        const quarantined = await client.query(`
            UPDATE public.basubasa_media_deletion_seals_v1
            SET state = 'quarantined', token = NULL, transition_at = $2
            WHERE media_id = $1 AND state = 'sealed' AND token IS NULL
            RETURNING media_id, state
        `, [mediaId, new Date(now)]);
        if (quarantined.rowCount !== 1 || quarantined.rows?.length !== 1 ||
            quarantined.rows[0].media_id !== mediaId ||
            quarantined.rows[0].state !== 'quarantined') {
            const error = new Error('DurableQuarantineTransitionNotVerified');
            error.code = 'DURABLE_QUARANTINE_UNVERIFIED';
            throw error;
        }
        return Object.freeze({
            outcome: 'INELIGIBLE_QUARANTINED',
            state: 'quarantined',
            reason: eligibility.reason,
            leaseToken: null
        });
    }

    const mediaRow = (await client.query(`
        SELECT id, storage_provider, object_key FROM public.media_assets WHERE id = $1
    `, [mediaId])).rows[0];

    if (!mediaRow) {
        const error = new Error("MissingMedia");
        error.code = "MISSING_MEDIA";
        throw error;
    }

    if (sealResult.rows[0].storage_provider !== mediaRow.storage_provider ||
        sealResult.rows[0].object_key !== mediaRow.object_key) {
        const error = new Error("DeletionSealStorageIdentityMismatch");
        error.code = "STORAGE_KEY_REASSIGNMENT_DETECTED";
        throw error;
    }
    const leaseToken = crypto.randomUUID();
    const claim = await client.query(`
        UPDATE public.basubasa_media_deletion_seals_v1
        SET state = 'deleting', token = $2, transition_at = $3
        WHERE media_id = $1 AND state = 'sealed' AND token IS NULL
        RETURNING media_id, token
    `, [mediaId, leaseToken, new Date(now)]);
    if (claim.rowCount !== 1 || claim.rows?.[0]?.token !== leaseToken) {
        const error = new Error("DeletionLeaseClaimConflict");
        error.code = "DELETION_LEASE_CONFLICT";
        throw error;
    }
    const lease = Object.freeze({
        mediaId,
        storageProvider: mediaRow.storage_provider,
        objectKey: mediaRow.object_key,
        state: "deleting",
        token: leaseToken,
        sealedAt: now,
        lastTransitionAt: now
    });
    return { lease, leaseToken };
}

async function recordUncertainOutcome(client, mediaId, { leaseToken, error, now = new Date() } = {}) {
    if (!UUID_REGEX.test(mediaId || "") || !UUID_REGEX.test(leaseToken || "")) {
        const e = new Error("ValidMediaIdAndLeaseTokenRequired");
        e.code = "INVALID_DELETION_LEASE";
        throw e;
    }
    const cleanCode = String(error?.code || error?.name || "UncertainOutcome")
        .replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);

    // Caller supplies an explicit DB transaction. Reject a stale worker before
    // modifying cleanup state; never ignore missing tables or lease mismatch.
    const result = await client.query(`
        UPDATE public.basubasa_media_deletion_seals_v1
        SET state = 'uncertain', token = NULL, transition_at = $3
        WHERE media_id = $1 AND state = 'deleting' AND token = $2
        RETURNING media_id
    `, [mediaId, leaseToken, now]);
    if (result.rowCount !== 1) {
        const e = new Error("DeletionLeaseTokenOrStateMismatch");
        e.code = "DELETION_LEASE_CONFLICT";
        throw e;
    }

    await client.query(`
        UPDATE public.basubasa_media_cleanup_queue
        SET state = 'uncertain', last_error = $2, next_retry_at = NULL
        WHERE media_id = $1
    `, [mediaId, cleanCode]);
    await client.query(`
        UPDATE public.basubasa_account_media_delete_jobs
        SET state = 'uncertain', last_error = $2, next_attempt_at = NULL
        WHERE media_id = $1
    `, [mediaId, cleanCode]);
    return { mediaId, state: "uncertain", cleanCode };
}

async function recordDeletionSuccess(client, mediaId, { leaseToken, receipt, now = new Date() } = {}) {
    if (!UUID_REGEX.test(mediaId || "") || !UUID_REGEX.test(leaseToken || "")) {
        const e = new Error("ValidMediaIdAndLeaseTokenRequired");
        e.code = "INVALID_DELETION_LEASE";
        throw e;
    }
    // A stale worker must never finalize another worker's lease.
    // A caller-supplied receipt is NOT independent R2/provider attestation,
    // but a missing or internally inconsistent receipt must never finalize.
    if (!receipt || receipt.confirmedAbsent !== true || receipt.mediaId !== mediaId ||
        receipt.leaseToken !== leaseToken || !["REMOVED", "ALREADY_ABSENT"].includes(receipt.outcome)) {
        const e = new Error("ConfirmedAbsenceReceiptRequired");
        e.code = "DELETION_ABSENCE_RECEIPT_REQUIRED";
        throw e;
    }
    const result = await client.query(`
        UPDATE public.basubasa_media_deletion_seals_v1
        SET state = 'deleted', token = NULL, deleted_at = $3, transition_at = $3
        WHERE media_id = $1 AND state = 'deleting' AND token = $2
        RETURNING media_id
    `, [mediaId, leaseToken, now]);
    if (result.rowCount !== 1) {
        const e = new Error("DeletionLeaseTokenOrStateMismatch");
        e.code = "DELETION_LEASE_CONFLICT";
        throw e;
    }

    await client.query(`
        UPDATE public.basubasa_media_cleanup_queue
        SET state = 'complete', last_error = NULL
        WHERE media_id = $1
    `, [mediaId]);
    await client.query(`
        UPDATE public.basubasa_account_media_delete_jobs
        SET state = 'complete', completed_at = $2, last_error = NULL
        WHERE media_id = $1
    `, [mediaId, now]);
    return { mediaId, state: "deleted", receipt };
}

async function verifyKeyReservation(client, { storageProvider, objectKey, mediaId } = {}) {
    // This check is an *additional* pre-I/O prerequisite, not proof that R2
    // will reject an unconditional delete raced by a later object replacement.
    if (!UUID_REGEX.test(mediaId || "") ||
        !["r2", "local", "object_storage"].includes(storageProvider) ||
        typeof objectKey !== "string" || !objectKey.trim()) {
        const error = new Error("ValidStorageIdentityRequired");
        error.code = "INVALID_STORAGE_IDENTITY";
        throw error;
    }

    const owners = await client.query(`
        SELECT id FROM public.media_assets
        WHERE storage_provider = $1 AND object_key = $2
    `, [storageProvider, objectKey]);

    // Exactly one canonical present owner is required. A missing media asset
    // does NOT mean that a key is safe to delete or to assign to new media.
    if (owners.rowCount !== 1 || owners.rows?.length !== 1 ||
        owners.rows[0].id !== mediaId) {
        const error = new Error("StorageKeyOwnerMissingOrChanged");
        error.code = "STORAGE_KEY_REASSIGNMENT_DETECTED";
        throw error;
    }

    // Reservation-table absence, missing row, duplicated/incomplete results,
    // or a different original owner must fail closed. Do not swallow 42P01.
    const res = await client.query(`
        SELECT original_media_id FROM public.basubasa_media_object_key_reservations_v1
        WHERE storage_provider = $1 AND object_key = $2
    `, [storageProvider, objectKey]);
    if (res.rowCount !== 1 || res.rows?.length !== 1 ||
        res.rows[0].original_media_id !== mediaId) {
        const error = new Error("StorageKeyReservationMissingOrChanged");
        error.code = "STORAGE_KEY_REASSIGNMENT_DETECTED";
        throw error;
    }

    return true;
}

async function revokePublicAccess(client, mediaId, { reason = "moderation_revocation", now = new Date() } = {}) {
    const result = await client.query(`
        UPDATE media_assets
        SET public_delivery_status = 'revoked',
            public_delivery_approved_at = NULL,
            deleted_at = COALESCE(deleted_at, $2)
        WHERE id = $1
        RETURNING id, public_delivery_status, deleted_at
    `, [mediaId, now]);

    return result.rowCount === 1 ? result.rows[0] : null;
}

module.exports = Object.freeze({
    STATES,
    isMissingR2,
    calculateRetryMinutes,
    createSealedLease,
    verifyHoldAwareDeletionEligibility,
    executeHoldAwareR2Deletion,
    revokePublicAccess,
    createDurableSeal,
    coordinateEvidenceAdmission,
    acquireDeletionLease,
    recordUncertainOutcome,
    recordDeletionSuccess,
    verifyKeyReservation
});

