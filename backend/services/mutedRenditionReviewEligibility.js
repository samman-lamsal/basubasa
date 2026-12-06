"use strict";

// Stage 4B2: selection for independently scanned private muted renditions.
// NO public pointer change and NO automatic approval. The two explicit flags
// must be enabled in the process that runs review or moderation.
const enabled =
    process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED === "1" &&
    process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED === "1";

// Correlated against `media_assets m`. All conditions must hold together:
// owner/reel/source association, existing mute hold, canonical private R2 key,
// and the exact prepared rendition attached to the still-current case.
// Retain public_delivery_status='pending' until separate human approval.
const preparedMutedRenditionSQL = enabled ? `(
    m.media_type = 'video'
    AND m.purpose = 'reel'
    AND m.mime_type = 'video/mp4'
    AND m.storage_provider = 'r2'
    AND m.object_key = ('reels/videos/' || m.id::text || '.mp4')
    AND m.size_bytes BETWEEN 16 AND 49999999
    AND m.status = 'ready'
    AND m.deleted_at IS NULL
    AND m.public_delivery_status = 'pending'
    AND m.public_delivery_approved_at IS NULL
    AND EXISTS (
        SELECT 1
        FROM public.basubasa_reel_audio_cases c
        JOIN public.reels r ON r.id = c.reel_id
        JOIN public.media_assets source_media ON source_media.id = c.source_video_media_id
        JOIN public.accounts owner ON owner.id = c.owner_account_id
        WHERE c.muted_video_media_id = m.id
          AND c.status = 'rendered'
          AND c.source_video_media_id <> m.id
          AND c.source_video_media_id = r.video_media_id
          AND c.owner_account_id = r.account_id
          AND c.owner_account_id = m.owner_account_id
          AND r.deleted_at IS NULL
          AND source_media.owner_account_id = m.owner_account_id
          AND source_media.media_type = 'video'
          AND source_media.mime_type = 'video/mp4'
          AND source_media.status = 'ready'
          AND source_media.deleted_at IS NULL
          AND owner.status = 'active'
          AND (owner.suspended_until IS NULL OR owner.suspended_until <= NOW())
    )
)` : 'FALSE';

// The reviewer queue exposes a rendition only after an actual completed scan.
// Flagged frames stay reviewable for rejection. The *approval* endpoint's
// existing stricter scan checks still reject any flagged frame.
const reviewableMutedRenditionSQL = enabled ? `(
    ${preparedMutedRenditionSQL}
    AND EXISTS (
        SELECT 1 FROM public.media_safety_jobs safety
        WHERE safety.media_id = m.id
          AND safety.status = 'review'
          AND safety.model_provider = 'openai'
          AND safety.completed_at IS NOT NULL
          AND safety.last_error_code IS NULL
          AND safety.result_summary->>'scan_type' = 'sampled_video_frames'
          AND (safety.result_summary->>'frames_scanned') ~ '^(1[0-2]|[1-9])$'
          AND safety.result_summary->'further_review_required' = 'true'::jsonb
          AND jsonb_typeof(safety.result_summary->'review_frame_numbers') = 'array'
    )
)` : 'FALSE';

module.exports = {enabled, preparedMutedRenditionSQL, reviewableMutedRenditionSQL};
