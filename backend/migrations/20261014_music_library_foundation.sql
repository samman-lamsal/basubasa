-- BASUBASA MUSIC STAGE 1 -- ONLY APPLY TO socialapp_test AFTER REVIEW.
-- Does NOT import songs, grant music rights, or modify existing Reels.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.basubasa_music_tracks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider varchar(40) NOT NULL CHECK (provider IN ('first_party','direct_license','partner')),
  provider_track_id varchar(160),
  title varchar(200) NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 200),
  artist varchar(200) NOT NULL CHECK(length(btrim(artist)) BETWEEN 1 AND 200),
  genre varchar(80) NOT NULL DEFAULT 'Other',
  duration_ms integer NOT NULL CHECK(duration_ms BETWEEN 1000 AND 3600000),
  status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','suspended')),
  -- Private R2 object keys, never returned by public API.
  audio_object_key varchar(512),
  preview_object_key varchar(512),
  -- Evidence stored privately; evidence reference must not be a public URL.
  rights_evidence_ref varchar(512),
  rights_verified_at timestamptz,
  rights_verified_by uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  sync_allowed boolean NOT NULL DEFAULT false,
  ugc_allowed boolean NOT NULL DEFAULT false,
  ads_allowed boolean NOT NULL DEFAULT false,
  mobile_allowed boolean NOT NULL DEFAULT false,
  worldwide_allowed boolean NOT NULL DEFAULT false,
  preview_allowed boolean NOT NULL DEFAULT false,
  license_starts_at timestamptz,
  license_expires_at timestamptz,
  rights_revoked_at timestamptz,
  featured_rank integer CHECK(featured_rank BETWEEN 1 AND 100000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT basubasa_music_date_valid CHECK (
    license_starts_at IS NULL OR license_expires_at IS NULL OR license_expires_at > license_starts_at),
  CONSTRAINT basubasa_music_approved_guard CHECK (
    status <> 'approved' OR (
      rights_verified_at IS NOT NULL AND rights_evidence_ref IS NOT NULL AND
      length(btrim(rights_evidence_ref)) > 0 AND
      audio_object_key IS NOT NULL AND preview_object_key IS NOT NULL AND
      rights_revoked_at IS NULL AND
      sync_allowed AND ugc_allowed AND ads_allowed AND
      mobile_allowed AND worldwide_allowed AND preview_allowed
    ))
);
CREATE UNIQUE INDEX basubasa_music_provider_track_uniq
  ON public.basubasa_music_tracks(provider, provider_track_id)
  WHERE provider_track_id IS NOT NULL;
CREATE INDEX basubasa_music_public_browse_idx
  ON public.basubasa_music_tracks(featured_rank, title, id)
  WHERE status='approved';

-- Future connection to actual Reels processing. This table does not
-- grant rights by itself. Production code must re-check rights at processing time.
CREATE TABLE public.basubasa_reel_music_uses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reel_id uuid NOT NULL UNIQUE REFERENCES public.reels(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
  track_id uuid NOT NULL REFERENCES public.basubasa_music_tracks(id) ON DELETE RESTRICT,
  clip_start_ms integer NOT NULL CHECK(clip_start_ms >= 0),
  clip_duration_ms integer NOT NULL CHECK(clip_duration_ms BETWEEN 1000 AND 180000),
  license_snapshot_ref varchar(512) NOT NULL,
  state varchar(20) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','mixed','muted','revoked')),
  mixed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX basubasa_reel_music_by_track
  ON public.basubasa_reel_music_uses(track_id, created_at DESC);

DO $grant$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='socialapp') THEN
    GRANT SELECT ON public.basubasa_music_tracks TO socialapp;
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_reel_music_uses TO socialapp;
  END IF;
END $grant$;
COMMIT;
