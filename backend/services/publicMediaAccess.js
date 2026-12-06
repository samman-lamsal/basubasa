
"use strict";

const flagOverride = require('./mediaFlagOverride');
const pool = require("../db");
const {deliveryHoldClause} = require("./reelAudioDeliveryHold");

const PUBLIC_MEDIA_QUERY = `
    SELECT
        m.id,
        m.object_key,
        m.size_bytes,
        m.mime_type,
        m.purpose,
        m.media_type,
        -- Each media has one safety-job row (media_id is its primary key).
        -- Only a completed, clear, error-free scan supplies public image
        -- bytes' SHA-256. A reset/requeued scan cannot reuse its old proof.
        (
            SELECT j.result_summary->>'content_sha256'
            FROM media_safety_jobs j
            WHERE j.media_id = m.id
              AND m.mime_type = 'image/webp'
              AND j.model_provider = 'openai'
              AND j.completed_at IS NOT NULL
              AND j.last_error_code IS NULL
              AND ((
                j.status = 'clear'
                AND j.result_summary->>'flagged' = 'false'
                AND CASE
                  WHEN jsonb_typeof(j.result_summary->'triggered_categories') = 'array'
                  THEN jsonb_array_length(j.result_summary->'triggered_categories') = 0
                  ELSE FALSE
                END
              ) OR (
                -- Mild-flag override (services/mediaFlagOverride.js): reasoned human approval after the scan.
                ${flagOverride.sqlOverridableScan('j')} AND ${flagOverride.sqlReasonedLatestApproval('m', 'j')}
              ))
        ) AS image_scan_sha256,
        (SELECT j.result_summary->>'content_sha256' FROM media_safety_jobs j
         WHERE j.media_id=m.id AND m.mime_type='video/mp4'
           AND j.status='review' AND j.model_provider='openai'
           AND j.completed_at IS NOT NULL AND j.last_error_code IS NULL) AS video_scan_sha256,
        COALESCE((
            SELECT np.is_private
            FROM normal_profiles np
            WHERE np.account_id = m.owner_account_id
        ), FALSE) AS owner_is_private
    FROM media_assets m
    JOIN accounts a
      ON a.id = m.owner_account_id
    WHERE m.id = $1::uuid
      ${deliveryHoldClause("m")}
      AND m.storage_provider = 'r2'
      AND m.status = 'ready'
      AND m.public_delivery_status = 'approved'
      AND m.public_delivery_approved_at IS NOT NULL
      -- Each approved database identity may authorize only its own
      -- canonical immutable R2 key. Never sign another object's key from
      -- stale or malformed metadata, even if the media flag is approved.
      AND (
          (m.purpose = 'post' AND m.media_type = 'image'
           AND m.mime_type = 'image/webp'
           AND m.object_key = 'posts/images/' || m.id::text || '.webp')
          OR
          (m.purpose = 'avatar' AND m.media_type = 'image'
           AND m.mime_type = 'image/webp'
           AND m.object_key = 'avatars/' || m.id::text || '.webp')
          OR
          (m.purpose = 'reel' AND m.media_type = 'video'
           AND m.mime_type = 'video/mp4'
           AND m.object_key = 'reels/videos/' || m.id::text || '.mp4')
          OR
          (m.purpose = 'reel' AND m.media_type = 'image'
           AND m.mime_type = 'image/webp'
           AND m.object_key = 'reels/thumbnails/' || m.id::text || '.webp')
      )
      -- Fail closed at metadata lookup, not just at the later signed-URL
      -- endpoint. A stale approved flag cannot substitute for the latest
      -- human decision or completed, unflagged safety evidence.
      AND (
          SELECT r.decision
          FROM media_delivery_reviews r
          WHERE r.media_id = m.id
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT 1
      ) = 'approve'
      AND EXISTS (
          SELECT 1 FROM media_safety_jobs j
          WHERE j.media_id = m.id
            AND j.model_provider = 'openai'
            AND j.completed_at IS NOT NULL
            AND j.last_error_code IS NULL
            AND (
                (
                    m.mime_type = 'image/webp'
                    AND (j.result_summary->>'content_sha256') ~ '^[a-f0-9]{64}$'
                    -- M-4: specialised child-safety hash check 'no_match' on the same bytes (privacy policy).
                    AND public.basubasa_media_hash_cleared_v1(m.id, j.result_summary->>'content_sha256')
                    AND ((
                        j.status = 'clear'
                        AND j.result_summary->>'flagged' = 'false'
                        AND CASE
                            WHEN jsonb_typeof(j.result_summary->'triggered_categories') = 'array'
                            THEN jsonb_array_length(j.result_summary->'triggered_categories') = 0
                            ELSE FALSE
                        END
                    ) OR (
                        -- Mild-flag override: only overridable categories + reasoned latest approval after the scan.
                        ${flagOverride.sqlOverridableScan('j')} AND ${flagOverride.sqlReasonedLatestApproval('m', 'j')}
                    ))
                )
                OR
                (
                    m.mime_type = 'video/mp4'
                    AND m.size_bytes >= 16 AND m.size_bytes < 50000000
                    AND (j.result_summary->>'content_sha256') ~ '^[a-f0-9]{64}$'
                    AND j.status = 'review'
                    AND j.result_summary->>'scan_type' = 'sampled_video_frames'
                    AND (j.result_summary->>'frames_scanned') ~ '^([1-9]|1[0-2])$'
                    AND j.result_summary->'further_review_required' = 'true'::jsonb
                    -- Human approval requires an explicit, complete review
                    -- list. A later incomplete/malformed worker result cannot
                    -- revive access through a stale approved media flag.
                    AND jsonb_typeof(j.result_summary->'review_frame_numbers') = 'array'
                    AND jsonb_array_length(j.result_summary->'review_frame_numbers') = 0
                    AND CASE
                        WHEN jsonb_typeof(j.result_summary->'flagged_frame_numbers') = 'array'
                        THEN jsonb_array_length(j.result_summary->'flagged_frame_numbers') = 0
                        ELSE FALSE
                    END
                )
            )
      )
      AND m.deleted_at IS NULL
      AND a.status = 'active'
      -- Lifecycle markers are independently authoritative. An inconsistent
      -- active status must not publish a deactivated/pending-deletion owner.
      -- This query runs again after remote I/O, before returning image bytes.
      AND a.deactivated_at IS NULL
      AND a.deletion_requested_at IS NULL
      AND (a.suspended_until IS NULL
           OR a.suspended_until <= NOW())

      AND (
          (m.purpose = 'post' AND EXISTS (
              SELECT 1
              FROM posts p
              WHERE p.media_id = m.id
                AND ${require("./postIdentity").readablePostIdentitySQL}
                AND p.account_id = m.owner_account_id
                AND p.deleted_at IS NULL
                AND (
                    p.expires_at IS NULL
                    OR p.expires_at > NOW()
                )
          ))

          OR (m.purpose = 'reel' AND EXISTS (
              SELECT 1
              FROM reels r
              WHERE (
                  r.video_media_id = m.id
                  OR r.thumbnail_media_id = m.id
              )
                AND r.account_id = m.owner_account_id
                AND r.deleted_at IS NULL
                AND NOT EXISTS (
                    SELECT 1 FROM unnest(ARRAY[r.video_media_id,r.thumbnail_media_id]) pair(id)
                    WHERE NOT EXISTS (
                        SELECT 1 FROM media_assets sibling
                        WHERE sibling.id=pair.id AND sibling.owner_account_id=r.account_id
                          AND sibling.status='ready' AND sibling.deleted_at IS NULL
                          AND sibling.public_delivery_status='approved'
                          AND sibling.public_delivery_approved_at IS NOT NULL
                          AND (SELECT review.decision FROM media_delivery_reviews review
                               WHERE review.media_id=sibling.id
                               ORDER BY review.created_at DESC,review.id DESC LIMIT 1)='approve'
                    )
                )
          ))

          OR (m.purpose = 'avatar' AND EXISTS (
              SELECT 1
              FROM normal_profiles np
              WHERE np.avatar_media_id = m.id
                AND np.account_id = m.owner_account_id
          ))
      )

      -- Private posts and Reels: only the owner and approved followers.
      -- Avatars remain public profile media (subject to block rules).
      AND (
          m.purpose = 'avatar'
          OR a.account_type <> 'normal'
          OR NOT EXISTS (
              SELECT 1 FROM normal_profiles privacy_owner
              WHERE privacy_owner.account_id = a.id
                AND privacy_owner.is_private = TRUE
          )
          OR (
              $2::uuid IS NOT NULL
              AND (
                  a.id = $2::uuid
                  OR EXISTS (
                      SELECT 1 FROM follows f
                      WHERE f.follower_account_id = $2::uuid
                        AND f.followed_account_id = a.id
                  )
              )
          )
      )

      AND (
          $2::uuid IS NULL
          OR NOT EXISTS (
              SELECT 1
              FROM blocks b
              WHERE (
                  b.blocker_account_id = m.owner_account_id
                  AND b.blocked_account_id = $2::uuid
              )
              OR (
                  b.blocker_account_id = $2::uuid
                  AND b.blocked_account_id = m.owner_account_id
              )
          )
      )
    /* DELIVERY_SCOPE */
    LIMIT 1
`;

async function findAuthorizedMedia(mediaId, viewerId = null, scope = 'public') {
    const predicates = {
        public: '',
        local: '',
        private: "AND a.account_type = 'normal' AND EXISTS (SELECT 1 FROM normal_profiles private_owner WHERE private_owner.account_id = a.id AND private_owner.is_private IS TRUE)",
        owner: 'AND m.owner_account_id = $2::uuid'
    };
    if (!Object.hasOwn(predicates, scope) || (['owner','private'].includes(scope) && !viewerId)) return null;
    const query = scope === 'local'
        ? PUBLIC_MEDIA_QUERY.replace("m.storage_provider = 'r2'", "m.storage_provider = 'local'")
        : PUBLIC_MEDIA_QUERY;
    const result = await pool.query(
        query.replace('/* DELIVERY_SCOPE */', predicates[scope]),
        [mediaId, viewerId]
    );

    return result.rows[0] || null;
}

const findPublicMedia = (mediaId, viewerId = null) => findAuthorizedMedia(mediaId, viewerId);
module.exports = { findPublicMedia, findAuthorizedMedia };
