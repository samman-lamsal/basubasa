-- REVIEW DRAFT, ONE SHOT. Not executed or approved for staging integration.
-- Separate approval must verify the local socket, roles, installed triggers and
-- exact snapshot. This guard is an accident barrier, not an authorization system.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $review$
BEGIN
    IF current_database() <> 'socialapp_test' OR inet_server_addr() IS NOT NULL THEN
        RAISE EXCEPTION 'Isolated local socialapp_test required';
    END IF;
    IF current_setting('basubasa.reviewed_identity_expand', true) IS DISTINCT FROM 'approved' THEN
        RAISE EXCEPTION 'Identity expansion requires separate reviewed execution approval';
    END IF;
END;
$review$;

-- Deliberately no defaults and no UPDATE/backfill. NULL = unclassified.
-- Existing alias UNIQUE constraints and foreign keys are not recreated/changed.
ALTER TABLE public.posts ADD COLUMN posting_mode varchar(10);
ALTER TABLE public.comments ADD COLUMN author_mode varchar(10);
ALTER TABLE public.reel_comments ADD COLUMN author_mode varchar(10);
ALTER TABLE public.notifications ADD COLUMN actor_mode varchar(10);

ALTER TABLE public.posts ADD CONSTRAINT basubasa_posts_mode_v1
    CHECK (posting_mode IN ('normal', 'anonymous')) NOT VALID;
ALTER TABLE public.comments ADD CONSTRAINT basubasa_comments_mode_v1
    CHECK (author_mode IN ('normal', 'anonymous')) NOT VALID;
ALTER TABLE public.reel_comments ADD CONSTRAINT basubasa_reel_comments_mode_v1
    CHECK (author_mode IN ('normal', 'anonymous')) NOT VALID;
ALTER TABLE public.notifications ADD CONSTRAINT basubasa_notifications_actor_mode_v1
    CHECK (actor_mode IN ('normal', 'anonymous')) NOT VALID;

-- These checks only constrain non-NULL values. They DO NOT enforce ownership,
-- immutability, non-NULL inserts, alias deletion safety, or readiness.
COMMIT;
