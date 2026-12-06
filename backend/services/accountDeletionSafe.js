"use strict";

// Stage FastTrack: durable deletion jobs committed atomically with account deletion.
// Never delete files or cloud objects from inside an account-deletion transaction.
const { validateCleanupTarget } = require("./mediaCleanupStorage");
const readiness = require("./identitySchemaReadiness");
const acquireCommentV2AccountScopedGate = require("./commentV2AccountScopedGate");

// Round 6 (owner decision 2026-11-05, HIDE): when the reviewed erasure migration
// 20261106_account_erasure_hide is installed, other users' comments that depend on this
// account's Posts/Reels/comments are hidden behind identity-free tombstones instead of
// being cascade-deleted. Without it, cross-account cascades still defer (closed gates) or
// refuse (open gates), exactly as before.
const HIDE_FUNCTION_SQL =
    "SELECT to_regprocedure('public.basubasa_account_erasure_hide_v1(uuid)') IS NOT NULL AS installed";
// Same key contract as basubasa_comment_create/edit/delete_v2 (they lock the actor, the Post
// owner and the parent author): erasure serializes with every comment writer touching it.
const COMMENT_ACCOUNT_LOCK_SQL =
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(" +
    "'basubasa:comment-account:v2:' || $1::text, 715019))";
const TOMBSTONE_PRUNE_LIMIT = 100;

const ACCOUNT_DELETION_DELAY = "30 days";

// Before examining cascade ownership, lock the parent rows that foreign
// content, reactions, reports, views and notifications can reference.
// PostgreSQL FK checks acquire KEY SHARE; FOR UPDATE blocks new references
// until this transaction ends. This is defense in depth, not acceptance of
// the complete writer-lock protocol or installed production schema.
// Large accounts must be handled by a separately reviewed batched protocol;
// never silently lock a prefix and then treat the cascade as closed.
const CASCADE_PARENT_LOCK_LIMIT = 1000;
const CASCADE_PARENT_TABLES = Object.freeze([
    "posts", "reels", "comments", "reel_comments", "stories",
    "story_highlights", "anonymous_aliases"
]);

async function lockOwnedCascadeParents(client, accountId) {
    for (const table of CASCADE_PARENT_TABLES) {
        // Names come from a source-level constant, never request data.
        const result = await client.query(
            `SELECT id FROM public.${table} WHERE account_id=$1 ` +
            `ORDER BY id LIMIT ${CASCADE_PARENT_LOCK_LIMIT + 1} FOR UPDATE`,
            [accountId]
        );
        if (!result || !Array.isArray(result.rows)) {
            return "CASCADE_PARENT_LOCK_RESULT_UNVERIFIED";
        }
        if (result.rows.length > CASCADE_PARENT_LOCK_LIMIT) {
            return "CASCADE_PARENT_LOCK_SET_TOO_LARGE";
        }
    }
    return null;
}

async function accountBlocker(client, accountId, mediaIds, hideInstalled) {
    const moderator = await client.query(
        "SELECT EXISTS(SELECT 1 FROM moderation_actions WHERE moderator_account_id=$1) AS blocked",
        [accountId]
    );
    if (moderator.rows[0].blocked) return "MODERATOR_AUDIT_RESTRICT";

    // Unified Post/Reel reports are retained for investigations; deleting
    // a reported item or its reporter must not silently destroy evidence.
    const reported = await client.query(`
        SELECT EXISTS (
            SELECT 1 FROM reports x
            LEFT JOIN posts p ON p.id=x.post_id
            LEFT JOIN comments c ON c.id=x.comment_id
            LEFT JOIN reels r ON r.id=x.reel_id
            LEFT JOIN reel_comments rc ON rc.id=x.reel_comment_id
            -- A report about another user's reply on this account's Post
            -- or Reel would otherwise be deleted through the parent FK
            -- CASCADE, even when the reply author is a different account.
            LEFT JOIN posts reported_reply_post ON reported_reply_post.id=c.post_id
            LEFT JOIN reels reported_reply_reel ON reported_reply_reel.id=rc.reel_id
            WHERE x.reporter_account_id=$1
               OR p.account_id=$1 OR c.account_id=$1
               OR r.account_id=$1 OR rc.account_id=$1
               OR reported_reply_post.account_id=$1
               OR reported_reply_reel.account_id=$1
        ) AS blocked`, [accountId]);
    if (reported.rows[0].blocked) return "POST_REEL_REPORT_EVIDENCE";

    // These legal/rightsholder records either retain a direct RESTRICT
    // reference to the account or to media which would otherwise be removed
    // by the account FK cascade.  Detect them before any dependent content or
    // cleanup journal is mutated, so a scheduled erasure is a deliberate,
    // auditable deferral rather than a late foreign-key failure.
    //
    // Do not delete, redact, or close any record here.  Each record has its
    // own lawful-retention and review policy; this worker only fails closed
    // until that policy has resolved the dependency.
    const legalRetentionChecks = [
        ["COPYRIGHT_CASE_RETENTION", `
            SELECT (
                EXISTS (
                    SELECT 1 FROM public.basubasa_copyright_cases c
                    WHERE c.owner_account_id=$1
                       OR c.claimant_account_id=$1
                       OR c.media_id=ANY($2::uuid[])
                       OR c.secondary_media_id=ANY($2::uuid[])
                )
                -- Copyright claimants, appellants and strike owners can
                -- otherwise lose accountable relationships through ON DELETE
                -- SET NULL / CASCADE without any deliberate legal review.
                OR EXISTS (
                    SELECT 1 FROM public.basubasa_copyright_appeals a
                    WHERE a.appellant_account_id=$1
                )
                OR EXISTS (
                    SELECT 1 FROM public.basubasa_copyright_strikes s
                    WHERE s.account_id=$1
                )
            ) AS blocked`, [accountId, mediaIds]],
        ["REEL_AUDIO_CASE_RETENTION", `
            SELECT EXISTS(
                SELECT 1 FROM public.basubasa_reel_audio_cases c
                WHERE c.owner_account_id=$1
                   OR c.source_video_media_id=ANY($2::uuid[])
                   OR c.muted_video_media_id=ANY($2::uuid[])
            ) AS blocked`, [accountId, mediaIds]],
        ["REEL_AUDIO_APPEAL_RETENTION", `
            SELECT EXISTS(
                SELECT 1 FROM public.basubasa_reel_audio_appeals a
                WHERE a.appellant_account_id=$1
            ) AS blocked`, [accountId]],
        ["REEL_MUSIC_RIGHTS_RETENTION", `
            SELECT EXISTS(
                SELECT 1 FROM public.basubasa_reel_music_uses u
                WHERE u.account_id=$1
            ) AS blocked`, [accountId]],
        // Include text-only incidents and late incidents without an effective
        // media hold. FK SET NULL alone must not decide lawful evidence erasure.
        // Historical records need an explicit retention/redaction decision;
        // this worker neither closes incidents nor silently drops their context.
        ["CHILD_SAFETY_RECORD_RETENTION", `
            SELECT EXISTS (
                SELECT 1 FROM public.basubasa_child_safety_reports c
                WHERE c.target_account_id=$1 OR c.media_id=ANY($2::uuid[])
            ) AS blocked`, [accountId, mediaIds]]
    ];
    for (const [reason, sql, parameters] of legalRetentionChecks) {
        const retained = await client.query(sql, parameters);
        if (retained.rowCount !== 1 ||
            typeof retained.rows?.[0]?.blocked !== "boolean") {
            return "LEGAL_RECORD_RETENTION_UNVERIFIED";
        }
        if (retained.rows[0].blocked) return reason;
    }

    // Cross-account content must not disappear as an unreviewed side-effect of
    // hard deleting this account. A foreign author's reply can be removed by
    // deleting an owned Post/Reel, or by recursively deleting an owned comment
    // on somebody else's Post/Reel. Foreign reactions, saves, story views and
    // notification recipients also sit below content FKs with CASCADE edges.
    // These checks are deliberately conservative and are NOT a concurrency
    // proof: the installed constraint/trigger graph and under-lock closure
    // still require separate PostgreSQL acceptance before enabling the new
    // writer protocol.
    // With the HIDE migration installed these dependants are retained (hidden) by
    // basubasa_account_erasure_hide_v1 under the same locks, so they no longer block.
    const foreignCascade = hideInstalled ? {rows: [{blocked: false}]} : await client.query(`
        WITH RECURSIVE post_descendants(id, account_id) AS (
            SELECT c.id, c.account_id FROM comments c WHERE c.account_id=$1
            UNION
            SELECT child.id, child.account_id FROM comments child
            JOIN post_descendants parent ON child.parent_comment_id=parent.id
        ), reel_descendants(id, account_id) AS (
            SELECT rc.id, rc.account_id FROM reel_comments rc WHERE rc.account_id=$1
            UNION
            SELECT child.id, child.account_id FROM reel_comments child
            JOIN reel_descendants parent ON child.parent_comment_id=parent.id
        )
        SELECT (
          EXISTS (
            SELECT 1 FROM comments c JOIN posts p ON p.id=c.post_id
            WHERE p.account_id=$1 AND c.account_id<>$1
          ) OR EXISTS (
            SELECT 1 FROM reel_comments rc JOIN reels r ON r.id=rc.reel_id
            WHERE r.account_id=$1 AND rc.account_id<>$1
          ) OR EXISTS (SELECT 1 FROM post_descendants WHERE account_id<>$1)
            OR EXISTS (SELECT 1 FROM reel_descendants WHERE account_id<>$1)
          OR EXISTS (
            SELECT 1 FROM reactions x JOIN posts p ON p.id=x.post_id
            WHERE p.account_id=$1 AND x.account_id<>$1
          ) OR EXISTS (
            SELECT 1 FROM saved_posts x JOIN posts p ON p.id=x.post_id
            WHERE p.account_id=$1 AND x.account_id<>$1
          ) OR EXISTS (
            SELECT 1 FROM reel_reactions x JOIN reels r ON r.id=x.reel_id
            WHERE r.account_id=$1 AND x.account_id<>$1
          ) OR EXISTS (
            SELECT 1 FROM saved_reels x JOIN reels r ON r.id=x.reel_id
            WHERE r.account_id=$1 AND x.account_id<>$1
          ) OR EXISTS (
            SELECT 1 FROM story_views v JOIN stories s ON s.id=v.story_id
            WHERE s.account_id=$1 AND v.viewer_account_id<>$1
          ) OR EXISTS (
            SELECT 1 FROM notifications n LEFT JOIN posts p ON p.id=n.post_id
            LEFT JOIN reels r ON r.id=n.reel_id
            WHERE n.recipient_account_id<>$1 AND (p.account_id=$1 OR r.account_id=$1)
          ) OR EXISTS (
            SELECT 1 FROM notifications n WHERE n.recipient_account_id<>$1
            AND (n.comment_id IN (SELECT id FROM post_descendants)
                 OR n.reel_comment_id IN (SELECT id FROM reel_descendants))
          )
        ) AS blocked`, [accountId]);
    if (!foreignCascade.rows[0] || foreignCascade.rows[0].blocked !== false) {
        return "CROSS_ACCOUNT_CASCADE_UNREVIEWED";
    }

    const unsettled = await client.query(`
        SELECT EXISTS (
            SELECT 1 FROM story_video_upload_intents
            WHERE owner_account_id=$1 AND status <> 'committed'
        ) AS blocked`, [accountId]);
    if (unsettled.rows[0].blocked) return "UNSETTLED_STORY_UPLOAD_INTENT";

    if (mediaIds.length === 0) return null;
    const ids = mediaIds;
    // Do not physically erase storage still referenced by a different account,
    // even if such an attachment is not normally allowed by API ownership rules.
    const outside = await client.query(`
      SELECT (
        EXISTS(SELECT 1 FROM posts WHERE media_id=ANY($1::uuid[]) AND account_id<>$2)
        OR EXISTS(SELECT 1 FROM reels WHERE (video_media_id=ANY($1::uuid[]) OR thumbnail_media_id=ANY($1::uuid[])) AND account_id<>$2)
        OR EXISTS(SELECT 1 FROM stories WHERE media_id=ANY($1::uuid[]) AND account_id<>$2)
        OR EXISTS(SELECT 1 FROM normal_profiles WHERE avatar_media_id=ANY($1::uuid[]) AND account_id<>$2)
      ) AS blocked`, [ids,accountId]);
    if (outside.rows[0].blocked) return "EXTERNAL_MEDIA_ATTACHMENT";
    // Preserve moderation/reporting evidence and existing retention workflows.
    // These require a separate legal/operations retention policy, not force deletion.
    const checks = [
        ["OPEN_OR_HISTORICAL_STORY_REPORT", "basubasa_story_reports", "media_id"],
        ["MEDIA_CLEANUP_HOLD", "basubasa_media_cleanup_holds", "media_id"],
        ["EXISTING_MEDIA_CLEANUP_QUEUE", "basubasa_media_cleanup_queue", "media_id"],
        ["EXISTING_MEDIA_CLEANUP_AUDIT", "basubasa_media_cleanup_audit", "media_id"],
        ["LEGACY_PROTECTED_MEDIA", "media_safety_legacy_local_allowlist", "media_id"]
    ];
    for (const [reason, table, column] of checks) {
        // Names above are hardcoded constants, not user-controlled identifiers.
        const found = await client.query(
            `SELECT EXISTS(SELECT 1 FROM public.${table} WHERE ${column}=ANY($1::uuid[])) AS blocked`,
            [ids]
        );
        if (found.rows[0].blocked) return reason;
    }
    return null;
}

async function deleteOne(pool, accountId) {
    const client = await pool.connect();
    let inTransaction = false;
    let commitAttempted = false;
    let committed = false;
    let originalError;
    try {
        await client.query("BEGIN");
        inTransaction = true;
        await client.query("SET LOCAL lock_timeout = '3s'");
        await client.query("SET LOCAL statement_timeout = '20s'");
        // Account-scoped protocol (open identity gates only; no SQL effect when closed):
        // auth-account key, then comment-account key, both before any row lock, in the
        // same order every converted writer uses.
        const hideInstalled = (await client.query(HIDE_FUNCTION_SQL)).rows[0]?.installed === true;
        const gatesOpen = readiness.IDENTITY_SCHEMA_READY === true &&
            readiness.IDENTITY_WRITERS_READY === true;
        if (gatesOpen) {
            if (!hideInstalled) {
                const error = new Error("Writer coordination is not ready");
                error.code = "WRITER_COORDINATION_NOT_READY";
                throw error;
            }
            await acquireCommentV2AccountScopedGate(client, [accountId]);
            await client.query(COMMENT_ACCOUNT_LOCK_SQL, [accountId]);
        }

        const account = await client.query(`
            SELECT id FROM accounts WHERE id=$1
              AND status='pending_deletion'
              AND deletion_requested_at IS NOT NULL
              AND deletion_requested_at <= NOW() - INTERVAL '30 days'
            FOR UPDATE`, [accountId]);
        if (account.rowCount !== 1) return "SKIPPED_NOT_DUE";

        const mediaResult = await client.query(`
            SELECT id,storage_provider,object_key,media_type,mime_type,size_bytes
            FROM media_assets WHERE owner_account_id=$1 ORDER BY id FOR UPDATE`, [accountId]);
        const mediaIds = mediaResult.rows.map(m => m.id);

        // Acquire FK-parent locks before any cross-account existence check.
        // account FOR UPDATE prevents new account-owned parents; locks below
        // prevent new FK references to already existing parents. All locks
        // and blocker reads occur on the SAME transaction client.
        const parentLockBoundary = await lockOwnedCascadeParents(client, accountId);
        if (parentLockBoundary) return "DEFERRED_" + parentLockBoundary;

        const blocker = await accountBlocker(client, accountId, mediaIds, hideInstalled);
        if (blocker) return "DEFERRED_" + blocker;

        const targets = [];
        for (const media of mediaResult.rows) {
            // Refuse unrecognized keys, media formats, and incomplete uploads.
            const valid = validateCleanupTarget(media);
            targets.push({ ...media, target: valid });
        }
        for (const media of targets) {
            const owners = await client.query(`
                SELECT COUNT(*)::int AS n FROM media_assets
                WHERE storage_provider=$1 AND object_key=$2`,
                [media.storage_provider, media.object_key]);
            if (owners.rows[0].n !== 1) return "DEFERRED_SHARED_STORAGE_KEY";
        }

        // Outbox records will persist independently of deleted accounts/media.
        for (const media of targets) {
            await client.query(`
              INSERT INTO basubasa_account_media_delete_jobs
                (media_id,storage_provider,object_key,media_type,mime_type,size_bytes)
              VALUES ($1,$2,$3,$4,$5,$6)
            `, [media.id,media.storage_provider,media.object_key,
                media.media_type,media.mime_type,media.size_bytes]);
        }

        if (hideInstalled) {
            const hidden = await client.query(
                "SELECT public.basubasa_account_erasure_hide_v1($1::uuid) AS result", [accountId]);
            const outcome = hidden.rows[0]?.result?.outcome;
            if (outcome === "too_large") return "DEFERRED_ERASURE_HIDE_SET_TOO_LARGE";
            if (outcome !== "ok") throw Error("ErasureHideResultUnverified");
        }

        // Delete these BEFORE deleting the account, to avoid ON DELETE RESTRICT
        // FK ordering problems with Stories and the duration attestation table.
        await client.query("DELETE FROM story_video_uploads WHERE owner_account_id=$1", [accountId]);
        await client.query("DELETE FROM stories WHERE account_id=$1", [accountId]);
        await client.query("DELETE FROM reels WHERE account_id=$1", [accountId]);
        await client.query("DELETE FROM posts WHERE account_id=$1", [accountId]);

        // Identity retention: after dependent Posts/Reels/Comments have cascaded,
        // a surviving notification to another account may still identify this
        // account as its actor. Current FKs would SET NULL the actor/alias on
        // account deletion. Never silently erase that evidence or defeat an
        // anonymous identity guard. Defer the WHOLE transaction until a reviewed
        // notification-retention/deletion policy and coordinated worker exist.
        // The finally/ROLLBACK path cancels the tentative media-delete journal.
        const retainedActorNotice = await client.query(`
            SELECT EXISTS (
                SELECT 1 FROM notifications n
                WHERE n.recipient_account_id <> $1
                  AND (
                      n.actor_account_id = $1
                      OR EXISTS (
                          SELECT 1 FROM anonymous_aliases aa
                          WHERE aa.id = n.actor_anonymous_alias_id
                            AND aa.account_id = $1
                      )
                  )
            ) AS blocked`, [accountId]);
        if (retainedActorNotice.rows[0].blocked) {
            return "DEFERRED_AUTHORED_NOTIFICATION_RETENTION";
        }

        // Remaining references should CASCADE or SET NULL. If any new FK
        // prevents deletion, the ENTIRE transaction (including jobs) rolls back.
        const deleted = await client.query(`
            DELETE FROM accounts WHERE id=$1 AND status='pending_deletion'
              AND deletion_requested_at <= NOW() - INTERVAL '30 days'
            RETURNING id`, [accountId]);
        if (deleted.rowCount !== 1) throw Error("AccountDeleteConflict");
        if (hideInstalled) {
            // Tombstones left without dependants (for example because this account's own
            // comments were their last children) are removed in the same transaction.
            await client.query("SELECT public.basubasa_erasure_prune_tombstones_v1($1)", [TOMBSTONE_PRUNE_LIMIT]);
        }

        commitAttempted = true;
        await client.query("COMMIT");
        committed = true;
        inTransaction = false;
        return "DELETED_QUEUED_" + targets.length;
    } catch (error) {
        originalError = error;
        throw error;
    } finally {
        let discard;
        if (inTransaction && !commitAttempted) {
            try { await client.query("ROLLBACK"); } catch (error) { discard = error; }
        }
        // Never return an uncertain transaction to the pool. Also never
        // report a successful deferral when ROLLBACK actually failed.
        // A COMMIT transport failure may mean the server committed despite
        // the client receiving an error; never pool that uncertain connection.
        // Failed BEGIN and uncertain COMMIT both require connection disposal.
        // A COMMIT transport error is never followed by ROLLBACK or replay.
        const connectionError = discard ||
            (!committed && (!inTransaction || commitAttempted) ? originalError : undefined);
        try { client.release(connectionError); }
        catch (releaseError) { if (!originalError && !discard) throw releaseError; }
        if (discard && !originalError) {
            const error = new Error("Account deletion rollback failed", {cause:discard});
            error.code = "ACCOUNT_DELETION_ROLLBACK_FAILED";
            throw error;
        }
    }
}

// Round 7: large accounts. Bounded, idempotent HIDE slices (20261108 migration), each in its own short
// transaction with the same coordination locks and retention blockers as deleteOne, then the
// ordinary deleteOne for the remainder and the account row. Stateless: an interrupted or restarted
// job continues from committed state. The account stays pending_deletion (hidden from every reader).
const STORY_BATCH_FUNCTION_SQL =
    "SELECT to_regprocedure('public.basubasa_account_erasure_story_batch_v1(uuid,integer)') IS NOT NULL AS installed";
const BATCH_FUNCTION_SQL =
    "SELECT to_regprocedure('public.basubasa_account_erasure_batch_v1(uuid,integer)') IS NOT NULL AS installed";
async function eraseBatchOnce(pool, accountId, batchSize) {
    const client = await pool.connect();
    let began = false, commitAttempted = false, committed = false, failure;
    try {
        await client.query("BEGIN"); began = true;
        await client.query("SET LOCAL lock_timeout = '3s'");
        await client.query("SET LOCAL statement_timeout = '20s'");
        if ((await client.query(BATCH_FUNCTION_SQL)).rows[0]?.installed !== true) return "BATCH_UNAVAILABLE";
        if (readiness.IDENTITY_SCHEMA_READY === true && readiness.IDENTITY_WRITERS_READY === true) {
            await acquireCommentV2AccountScopedGate(client, [accountId]);
            await client.query(COMMENT_ACCOUNT_LOCK_SQL, [accountId]);
        }
        const account = await client.query(`
            SELECT id FROM accounts WHERE id=$1 AND status='pending_deletion'
              AND deletion_requested_at IS NOT NULL
              AND deletion_requested_at <= NOW() - INTERVAL '30 days' FOR UPDATE`, [accountId]);
        if (account.rowCount !== 1) return "SKIPPED_NOT_DUE";
        const media = await client.query("SELECT id FROM media_assets WHERE owner_account_id=$1 ORDER BY id", [accountId]);
        // Retention holds are re-checked before EVERY slice: a hold that arrives mid-job stops it.
        const blocker = await accountBlocker(client, accountId, media.rows.map(m => m.id), true);
        if (blocker) return "DEFERRED_" + blocker;
        const r = await client.query("SELECT public.basubasa_account_erasure_batch_v1($1::uuid,$2::integer) AS result",
            [accountId, batchSize]);
        const result = r.rows[0]?.result;
        if (result?.outcome === "too_large") return "DEFERRED_ERASURE_HIDE_SET_TOO_LARGE";
        if (result?.outcome !== "ok" || typeof result.remaining !== "boolean") throw Error("ErasureBatchResultUnverified");
        // Round 8: Stories / Highlights / Story video attestations in the same bounded transaction
        // (20261110 migration). Without it, Stories stay in the final deleteOne as before.
        let storiesRemaining = false;
        if ((await client.query(STORY_BATCH_FUNCTION_SQL)).rows[0]?.installed === true) {
            const s = await client.query("SELECT public.basubasa_account_erasure_story_batch_v1($1::uuid,$2::integer) AS result",
                [accountId, batchSize]);
            if (s.rows[0]?.result?.outcome !== "ok" || typeof s.rows[0].result.remaining !== "boolean") throw Error("StoryErasureBatchResultUnverified");
            storiesRemaining = s.rows[0].result.remaining;
        }
        commitAttempted = true;
        await client.query("COMMIT"); committed = true;
        return result.remaining || storiesRemaining ? "CONTINUE" : "READY";
    } catch (error) { failure = error; throw error; }
    finally {
        if (began && !commitAttempted) { try { await client.query("ROLLBACK"); } catch (e) { failure = failure || e; } }
        try { client.release(committed ? undefined : failure); } catch (_) { /* preserve original */ }
    }
}
async function eraseInBatches(pool, accountId, {batchSize = 200, maxBatches = 1000} = {}) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500 ||
        !Number.isSafeInteger(maxBatches) || maxBatches < 1) throw new TypeError("Invalid erasure batch options");
    let batches = 0;
    for (; batches < maxBatches; batches++) {
        const step = await eraseBatchOnce(pool, accountId, batchSize);
        if (step === "READY") break;
        if (step !== "CONTINUE") return {status: step, batches};
    }
    if (batches >= maxBatches) return {status: "BATCH_LIMIT_REACHED_RESUME_LATER", batches};
    return {status: await deleteOne(pool, accountId), batches: batches + 1};
}

module.exports = { deleteOne, eraseInBatches, ACCOUNT_DELETION_DELAY };
