-- REVIEW ONLY, NOT INSTALLED. Requires separate disposable-PG18 acceptance
-- and deployment authorization. No role/permission or retention-policy changes.
-- Dependencies: 20261014_copyright_notice_review_foundation.sql and
-- 20261014_reel_audio_rights_stage3.sql (or their reconciled schema equivalents).
-- Execute as standalone statements, never inside a migration transaction:
-- CREATE INDEX CONCURRENTLY cannot run inside BEGIN/COMMIT.
-- Inspect pg_index validity and exact definitions before resuming a failed build.
-- Do not hide an invalid/incompatible existing index using IF NOT EXISTS.
SET lock_timeout = '3s';
SET statement_timeout = '60s';

-- All states are retained by existing legal-evidence checks. A status-filtered
-- index would omit closed cases and is intentionally not used.
CREATE INDEX CONCURRENTLY basubasa_copyright_media_reference_idx
 ON public.basubasa_copyright_cases (media_id);
CREATE INDEX CONCURRENTLY basubasa_copyright_secondary_reference_idx
 ON public.basubasa_copyright_cases (secondary_media_id);
CREATE INDEX CONCURRENTLY basubasa_reel_audio_source_reference_idx
 ON public.basubasa_reel_audio_cases (source_video_media_id);

-- Existing UNIQUE constraints already index Reel video/thumbnail, Story media
-- and muted rendition IDs. Do not duplicate those indexes.
RESET statement_timeout;
RESET lock_timeout;
