-- REVIEW DRAFT, ONE SHOT. Feature remains unmounted and inactive.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $review$
BEGIN
    IF current_database() <> 'socialapp_test' OR inet_server_addr() IS NOT NULL THEN
        RAISE EXCEPTION 'Isolated local socialapp_test required';
    END IF;
    IF current_setting('basubasa.reviewed_post_suppression', true) IS DISTINCT FROM 'approved' THEN
        RAISE EXCEPTION 'Separate suppression schema approval required';
    END IF;
END;
$review$;
CREATE TABLE public.basubasa_hidden_posts (
    viewer_account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (viewer_account_id, post_id)
);
CREATE INDEX basubasa_hidden_posts_post_idx ON public.basubasa_hidden_posts(post_id);
-- No block/follow mutations, grants, RLS policy assumptions or endpoint activation.
-- Required before use: authenticated viewer scoping, uniform unavailable-target
-- responses, concurrency-safe quotas and complete read/count/media enforcement.
COMMIT;
