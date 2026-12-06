-- Basubasa Stage 3A: tables only. No Stories endpoints are enabled.
-- Apply ONLY to disposable socialapp_test with the guarded installer.
-- Later API/media-retention migrations are required before public release.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

CREATE TABLE public.stories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    media_id UUID NOT NULL UNIQUE REFERENCES public.media_assets(id) ON DELETE RESTRICT,
    caption VARCHAR(500),
    audience VARCHAR(16) NOT NULL DEFAULT 'profile'
        CONSTRAINT stories_audience_check CHECK (audience IN ('profile')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + interval '24 hours'),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT stories_expiry_check CHECK (
        expires_at > created_at AND expires_at <= created_at + interval '24 hours'
    ),
    CONSTRAINT stories_deletion_check CHECK (
        deleted_at IS NULL OR deleted_at >= created_at
    )
);

CREATE INDEX stories_owner_active_idx
    ON public.stories(account_id, created_at DESC, id DESC)
    WHERE deleted_at IS NULL;
CREATE INDEX stories_expiry_idx
    ON public.stories(expires_at, id)
    WHERE deleted_at IS NULL;

CREATE TABLE public.story_views (
    story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    viewer_account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    first_viewed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (story_id, viewer_account_id)
);
CREATE INDEX story_views_by_viewer_idx
    ON public.story_views(viewer_account_id, first_viewed_at DESC);

CREATE TABLE public.story_highlights (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    title VARCHAR(60) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    CONSTRAINT story_highlights_title_check CHECK (length(btrim(title)) BETWEEN 1 AND 60)
);
CREATE INDEX story_highlights_owner_idx
    ON public.story_highlights(account_id, created_at DESC, id DESC)
    WHERE deleted_at IS NULL;

CREATE TABLE public.story_highlight_items (
    highlight_id UUID NOT NULL REFERENCES public.story_highlights(id) ON DELETE CASCADE,
    story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    position SMALLINT NOT NULL CHECK (position BETWEEN 0 AND 99),
    added_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (highlight_id, story_id),
    UNIQUE (highlight_id, position)
);
CREATE INDEX story_highlight_items_story_idx
    ON public.story_highlight_items(story_id);

-- Protect story attachments even if an application route is buggy.
-- This protects against using another user's media and races with the cleanup worker.
CREATE FUNCTION public.basubasa_story_media_ownership_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $guard$
DECLARE
    actual_owner UUID;
    media_deleted TIMESTAMPTZ;
    media_status VARCHAR;
BEGIN
    SELECT m.owner_account_id, m.deleted_at, m.status
      INTO actual_owner, media_deleted, media_status
      FROM public.media_assets m
     WHERE m.id = NEW.media_id
     FOR SHARE OF m;
    IF NOT FOUND OR actual_owner IS DISTINCT FROM NEW.account_id
       OR media_deleted IS NOT NULL OR media_status IS DISTINCT FROM 'ready' THEN
        RAISE EXCEPTION 'Story media unavailable or owned by another account'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.basubasa_story_media_ownership_guard_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_story_media_ownership_guard_v1
BEFORE INSERT OR UPDATE OF media_id, account_id ON public.stories
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_media_ownership_guard_v1();

-- Highlights must never allow joining someone else's Story.
CREATE FUNCTION public.basubasa_highlight_owner_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $guard$
DECLARE
    highlight_owner UUID;
    story_owner UUID;
BEGIN
    SELECT h.account_id INTO highlight_owner
      FROM public.story_highlights h
     WHERE h.id = NEW.highlight_id AND h.deleted_at IS NULL
     FOR SHARE OF h;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Highlight unavailable' USING ERRCODE = '23514';
    END IF;
    SELECT s.account_id INTO story_owner
      FROM public.stories s
     WHERE s.id = NEW.story_id AND s.deleted_at IS NULL
     FOR SHARE OF s;
    IF NOT FOUND OR story_owner IS DISTINCT FROM highlight_owner THEN
        RAISE EXCEPTION 'Story and Highlight owners must match' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.basubasa_highlight_owner_guard_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_highlight_owner_guard_v1
BEFORE INSERT OR UPDATE OF story_id, highlight_id ON public.story_highlight_items
FOR EACH ROW EXECUTE FUNCTION public.basubasa_highlight_owner_guard_v1();

-- A privileged migration account may also create a separate unprivileged app user.
DO $grant$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'socialapp') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            public.stories, public.story_views,
            public.story_highlights, public.story_highlight_items
        TO socialapp;
    END IF;
END;
$grant$;
