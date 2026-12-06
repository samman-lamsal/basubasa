"use strict";

// One canonical visibility policy for Story metadata AND Story bytes.
// Every view rechecks private accounts, follow/block status, Story expiry,
// account suspension and the current moderation decision.
const pool = require("../db");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Separate dark-launch gate: the image Story routes remain unchanged.
// Video cannot be created through the API until the dedicated upload and
// human-review pipeline is installed and independently verified.
const VIDEO_READS = process.env.BASUBASA_VIDEO_STORIES_ENABLED === "1";
const VIDEO_PUBLISH = VIDEO_READS && process.env.BASUBASA_STORY_MEDIA_REVIEW_ENABLED === "1" && process.env.BASUBASA_STORY_VIDEO_PUBLISH_ENABLED === "1";
const videoEnabledSQL = VIDEO_READS ? "TRUE" : "FALSE";
// Every Story/Highlight attachment requires moderator approval and the latest
// review decision. Automated safety clearance alone never publishes media.
const storyDeliverySQL = `(
    m.public_delivery_status = 'approved'
    AND m.public_delivery_approved_at IS NOT NULL
    AND (SELECT r.decision FROM public.media_delivery_reviews r
         WHERE r.media_id=m.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1)='approve'
)`;
const approvedTypeSQL = `(
     (m.purpose = 'post' AND m.media_type = 'image'
       AND m.mime_type = 'image/webp'
       AND m.object_key = ('posts/images/' || m.id::text || '.webp')
       AND m.size_bytes > 0 AND m.size_bytes <= 10000000
       AND s.duration_ms IS NULL)
     OR (${videoEnabledSQL} AND m.purpose = 'story' AND m.media_type = 'video'
       AND m.mime_type = 'video/mp4'
       AND m.object_key = ('reels/videos/' || m.id::text || '.mp4')
       AND m.size_bytes > 0 AND m.size_bytes <= 50000000
       AND s.duration_ms BETWEEN 1 AND 30000
       AND m.width = 720 AND m.height = 1280
       AND EXISTS (SELECT 1 FROM public.story_video_uploads v
          WHERE v.media_id=m.id AND v.owner_account_id=s.account_id
            AND v.duration_ms=s.duration_ms AND v.width=m.width AND v.height=m.height))
)`;
const safetySQL = `(
    (m.media_type = 'image' AND EXISTS (
      SELECT 1 FROM public.media_safety_jobs j
      WHERE j.media_id = m.id AND j.model_provider = 'openai'
        AND j.completed_at IS NOT NULL AND j.last_error_code IS NULL
        AND j.result_summary->>'content_sha256' ~ '^[a-f0-9]{64}$'
        AND j.status = 'clear' AND j.result_summary->>'flagged' = 'false'
        AND CASE WHEN jsonb_typeof(j.result_summary->'triggered_categories') = 'array'
          THEN jsonb_array_length(j.result_summary->'triggered_categories') = 0
          ELSE FALSE END))
    OR (${videoEnabledSQL} AND m.media_type = 'video' AND EXISTS (
      SELECT 1 FROM public.media_safety_jobs j
      WHERE j.media_id = m.id AND j.model_provider = 'openai'
        AND j.completed_at IS NOT NULL AND j.last_error_code IS NULL
        AND j.result_summary->>'content_sha256' ~ '^[a-f0-9]{64}$'
        AND j.status = 'review' AND j.result_summary->>'scan_type' = 'sampled_video_frames'
        AND CASE WHEN (j.result_summary->>'frames_scanned') ~ '^[0-9]{1,2}$'
          THEN (j.result_summary->>'frames_scanned')::int BETWEEN 1 AND 12
          ELSE FALSE END
        AND j.result_summary->>'further_review_required' = 'true'
        -- A completed sample count alone is not clearance. Recheck BOTH
        -- independent frame lists for every Story/Highlight view. A later
        -- flagged result must block bytes even when approval is still set.
        AND CASE WHEN jsonb_typeof(j.result_summary->'review_frame_numbers') = 'array'
          THEN jsonb_array_length(j.result_summary->'review_frame_numbers') = 0
          ELSE FALSE END
        AND CASE WHEN jsonb_typeof(j.result_summary->'flagged_frame_numbers') = 'array'
          THEN jsonb_array_length(j.result_summary->'flagged_frame_numbers') = 0
          ELSE FALSE END))
)`;

const visibleBase = `
 FROM public.stories s
 JOIN public.media_assets m ON m.id = s.media_id AND m.owner_account_id = s.account_id
 JOIN public.accounts a ON a.id = s.account_id
 JOIN public.normal_profiles np ON np.account_id = a.id
 WHERE s.deleted_at IS NULL
   AND a.account_type = 'normal' AND a.status = 'active'
   AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
   AND (a.suspended_until IS NULL OR a.suspended_until <= NOW())
   AND m.storage_provider = 'r2' AND ${approvedTypeSQL}
   AND m.status = 'ready' AND m.deleted_at IS NULL
   AND ${storyDeliverySQL}
   AND (a.id = $2::uuid OR
      (np.is_private IS FALSE AND $2::uuid IS NOT NULL) OR
      EXISTS (SELECT 1 FROM public.follows f
              WHERE f.follower_account_id = $2::uuid AND f.followed_account_id = a.id))
   AND NOT EXISTS (
     SELECT 1 FROM public.blocks b
     WHERE (b.blocker_account_id = $2::uuid AND b.blocked_account_id = a.id)
        OR (b.blocker_account_id = a.id AND b.blocked_account_id = $2::uuid))
   AND ${safetySQL}
`;

// Normal Stories expire. Explicitly retained Highlight views do not, but
// must still satisfy the same account, block, moderation and media gates.
const visibleFrom = visibleBase + ' AND s.expires_at > NOW()';
const highlightFrom = visibleBase + ` AND EXISTS (
    SELECT 1 FROM public.story_highlight_items shi
    JOIN public.story_highlights sh ON sh.id = shi.highlight_id
    WHERE shi.story_id = s.id AND sh.id = $3::uuid AND sh.deleted_at IS NULL AND sh.account_id = s.account_id
)`;

const fields = `s.id, s.account_id, s.media_id, s.caption,
 s.created_at, s.expires_at, s.duration_ms,
 m.media_type, m.mime_type,
 to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor,
 m.object_key, m.size_bytes,
 (SELECT j.result_summary->>'content_sha256' FROM public.media_safety_jobs j
  WHERE j.media_id=m.id) AS scan_sha256,
 a.account_type, np.is_private`;

async function visibleStory(storyId, viewerId, db = pool) {
    const r = await db.query(`SELECT ${fields} ${visibleFrom} AND s.id = $1::uuid LIMIT 1`, [storyId,viewerId]);
    return r.rows[0] || null;
}

async function listVisibleStories(ownerId, viewerId, limit, before = null) {
    // Keyset pagination avoids slow large offsets and repeated records.
    const r = await pool.query(`SELECT ${fields} ${visibleFrom}
       AND s.account_id = $1::uuid
       AND ($4::timestamptz IS NULL OR (s.created_at, s.id) < ($4::timestamptz, $5::uuid))
       ORDER BY s.created_at DESC, s.id DESC LIMIT $3::int`,
       [ownerId,viewerId,limit,before?.createdAt || null,before?.id || null]);
    return r.rows;
}

// New media cannot be attached until moderation is fully approved.
// It is exclusively Story media, not simultaneously a post, Reel or avatar.
const attachableMediaSQL = `
 SELECT m.id FROM public.media_assets m
 WHERE m.id = $1::uuid AND m.owner_account_id = $2::uuid
   AND m.storage_provider = 'r2' AND m.purpose = 'post'
   AND m.media_type = 'image' AND m.mime_type = 'image/webp'
   AND m.object_key = ('posts/images/' || m.id::text || '.webp')
   AND m.size_bytes > 0 AND m.size_bytes <= 10000000
   AND m.deleted_at IS NULL AND m.status = 'ready'
   AND ${storyDeliverySQL}
   AND EXISTS (SELECT 1 FROM public.media_safety_jobs j
       WHERE j.media_id = m.id AND j.model_provider = 'openai'
         AND j.status = 'clear' AND j.last_error_code IS NULL
         AND j.completed_at IS NOT NULL
         AND j.result_summary->>'content_sha256' ~ '^[a-f0-9]{64}$'
         AND j.result_summary->>'flagged' = 'false'
         AND CASE WHEN jsonb_typeof(j.result_summary->'triggered_categories') = 'array'
          THEN jsonb_array_length(j.result_summary->'triggered_categories') = 0 ELSE FALSE END)
   AND NOT EXISTS (SELECT 1 FROM public.posts p WHERE p.media_id = m.id)
   AND NOT EXISTS (SELECT 1 FROM public.reels r
      WHERE r.video_media_id = m.id OR r.thumbnail_media_id = m.id)
   AND NOT EXISTS (SELECT 1 FROM public.normal_profiles np WHERE np.avatar_media_id = m.id)
   FOR UPDATE OF m`;

// Server-owned video metadata is authoritative; the request cannot supply duration.
// The parent media row is locked against concurrent attachment/deletion changes.
const attachableApprovedVideoSQL = `
 SELECT m.id,v.duration_ms FROM public.media_assets m
 JOIN public.story_video_uploads v ON v.media_id=m.id AND v.owner_account_id=m.owner_account_id
 WHERE m.id=$1::uuid AND m.owner_account_id=$2::uuid
   AND m.purpose='story' AND m.media_type='video' AND m.mime_type='video/mp4'
   AND m.storage_provider='r2'
   AND m.object_key=('reels/videos/' || m.id::text || '.mp4')
   AND m.width=720 AND m.height=1280 AND v.width=720 AND v.height=1280
   AND v.duration_ms BETWEEN 1 AND 30000
   AND m.size_bytes BETWEEN 100 AND 26214400
   AND m.deleted_at IS NULL AND m.status='ready'
   AND m.public_delivery_status='approved'
   AND m.public_delivery_approved_at IS NOT NULL
   AND (SELECT r.decision FROM public.media_delivery_reviews r
       WHERE r.media_id=m.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1)='approve'
   AND EXISTS (SELECT 1 FROM public.media_safety_jobs j WHERE j.media_id=m.id
       AND j.model_provider='openai' AND j.completed_at IS NOT NULL
       AND j.result_summary->>'content_sha256' ~ '^[a-f0-9]{64}$'
       AND j.last_error_code IS NULL AND j.status='review'
       AND j.result_summary->>'scan_type'='sampled_video_frames'
       AND j.result_summary->>'further_review_required'='true'
       AND CASE WHEN (j.result_summary->>'frames_scanned') ~ '^[0-9]{1,2}$'
         THEN (j.result_summary->>'frames_scanned')::int BETWEEN 1 AND 12 ELSE FALSE END
       -- Attachment approval cannot treat flagged sampled frames as safe.
       AND CASE WHEN jsonb_typeof(j.result_summary->'review_frame_numbers') = 'array'
         THEN jsonb_array_length(j.result_summary->'review_frame_numbers') = 0
         ELSE FALSE END
       AND CASE WHEN jsonb_typeof(j.result_summary->'flagged_frame_numbers') = 'array'
         THEN jsonb_array_length(j.result_summary->'flagged_frame_numbers') = 0
         ELSE FALSE END)
   AND NOT EXISTS (SELECT 1 FROM public.stories s WHERE s.media_id=m.id)
   AND NOT EXISTS (SELECT 1 FROM public.posts p WHERE p.media_id=m.id)
   AND NOT EXISTS (SELECT 1 FROM public.reels r
       WHERE r.video_media_id=m.id OR r.thumbnail_media_id=m.id)
   AND NOT EXISTS (SELECT 1 FROM public.normal_profiles np WHERE np.avatar_media_id=m.id)
 FOR UPDATE OF m,v`;

async function visibleHighlightStory(highlightId, storyId, viewerId, db = pool) {
    const r = await db.query(`SELECT ${fields} ${highlightFrom} AND s.id = $1::uuid LIMIT 1`,
      [storyId, viewerId, highlightId]);
    return r.rows[0] || null;
}

async function listVisibleHighlightStories(highlightId, viewerId, db = pool) {
    const r = await db.query(`SELECT ${fields},
      (SELECT shi.position FROM public.story_highlight_items shi
       WHERE shi.highlight_id = $3::uuid AND shi.story_id = s.id) AS position
      ${highlightFrom} AND $1::uuid IS NULL
      ORDER BY position ASC LIMIT 100`, [null, viewerId, highlightId]);
    return r.rows;
}

module.exports = {UUID,visibleStory,listVisibleStories,attachableMediaSQL,
    attachableApprovedVideoSQL,VIDEO_PUBLISH,
    visibleHighlightStory,listVisibleHighlightStories};
