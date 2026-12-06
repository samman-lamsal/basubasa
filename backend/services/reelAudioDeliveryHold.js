"use strict";

// Stage 4A delivery hold. This is NOT a final mute or a media replacement.
// Keep the gate disabled until its schema and API tests are verified.
// The flag is process-local and should be configured only in controlled staging.
const enabled = process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED === '1';

function deliveryHoldClause(alias) {
    if (alias !== 'm') throw new Error('Unsupported media table alias');
    if (!enabled) return '';
    // Blocks the ORIGINAL source video, not its future muted replacement.
    // Every new delivery request must recheck the audio case.
    return `AND NOT EXISTS (
        SELECT 1 FROM public.basubasa_reel_audio_cases audio_hold
        WHERE audio_hold.source_video_media_id = ${alias}.id
          AND audio_hold.status IN (
            'mute_queued','rendered','muted',
            'appeal_pending','appeal_rejected'
          )
    )`;
}

module.exports = {deliveryHoldClause, enabled};
