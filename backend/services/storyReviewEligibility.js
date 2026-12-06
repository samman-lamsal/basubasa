"use strict";
// Stage 3G2A: not active unless explicitly enabled for isolated testing.
// This SQL expression requires reserved, private, canonical pending Story R2
// videos. It does not make uploaded media accessible to ordinary users.
const ENABLED = process.env.BASUBASA_STORY_MEDIA_REVIEW_ENABLED === "1";
const pendingStoryVideoSQL = ENABLED ? `(
    m.purpose = 'story'
    AND m.media_type = 'video'
    AND m.mime_type = 'video/mp4'
    AND m.storage_provider = 'r2'
    AND m.object_key = ('reels/videos/' || m.id::text || '.mp4')
    AND m.size_bytes BETWEEN 16 AND 50000000
    AND m.status = 'ready'
    AND m.deleted_at IS NULL
    AND m.public_delivery_status = 'pending'
    AND EXISTS (
        SELECT 1 FROM public.accounts owner
        WHERE owner.id = m.owner_account_id
          AND owner.account_type = 'normal'
          AND owner.status = 'active'
          AND (owner.suspended_until IS NULL OR owner.suspended_until <= NOW())
    )
)` : 'FALSE';
module.exports = { pendingStoryVideoSQL };
