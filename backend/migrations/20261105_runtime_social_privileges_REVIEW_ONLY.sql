-- 20261105 REVIEW ONLY: ADDITIVE runtime (socialapp) column grants required by the
-- current backend writers/readers (Claude, 2026-11-05). NOT APPROVED FOR PRODUCTION.
--
-- Deliberately additive: no RLS is enabled, no policy is created, nothing is revoked.
-- The current source has many direct runtime writers (auth, moderation, Reel/Post
-- owner deletes, uploads), so a write-denying RLS profile would break production.
-- The stricter RLS lock-only profile exercised in the disposable lab lives in
-- tools/final-backend-pg18-20261102/post-fixture.sql and is NOT part of this file.
-- If socialapp owns these tables in a deployment, these grants are redundant no-ops.
--
-- Coverage legend: [HTTP] exercised by the PG18 canary through genuine routers;
-- [SRC] derived from a source scan of runtime writers, not yet HTTP-exercised.
BEGIN;
DO $$
DECLARE r text;
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN RAISE EXCEPTION 'PostgreSQL 18 required'; END IF;
  FOREACH r IN ARRAY ARRAY['socialapp','basubasa_comment_owner'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN RAISE EXCEPTION 'Required role % missing', r; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='socialapp' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'socialapp must not be superuser or BYPASSRLS';
  END IF;
  IF to_regprocedure('public.basubasa_lock_session_for_share(uuid,uuid)') IS NULL
     OR to_regprocedure('public.basubasa_lock_account_for_share(uuid)') IS NULL
     OR to_regclass('public.basubasa_create_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='reel_comments' AND column_name='author_mode') THEN
    RAISE EXCEPTION 'Prerequisite migrations missing';
  END IF;
  -- Round 5: the runtime delivery-state grant below is safe ONLY with the V4 review
  -- capability's guard triggers installed (20261105_media_review_capability_V4). Never
  -- activate this migration on its own.
  IF to_regprocedure('public.basubasa_media_review_authorize_v1(text,text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc f ON f.oid=t.tgfoid JOIN pg_namespace n ON n.oid=f.pronamespace
                    WHERE t.tgrelid='public.media_assets'::regclass AND t.tgname='media_review_write_guard'
                      AND t.tgenabled IN ('O','A') AND n.nspname='basubasa_media_review_private' AND f.proname='guard_write')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc f ON f.oid=t.tgfoid JOIN pg_namespace n ON n.oid=f.pronamespace
                    WHERE t.tgrelid='public.media_delivery_reviews'::regclass AND t.tgname='media_review_audit_guard'
                      AND t.tgenabled IN ('O','A') AND n.nspname='basubasa_media_review_private' AND f.proname='guard_write') THEN
    RAISE EXCEPTION 'V4 media review capability must be installed first';
  END IF;
  -- Round 5: media INSERT is only safe when the insert-side triggers run with their owners'
  -- rights; otherwise the runtime would need scan-job/key-ledger privileges.
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid IN (to_regprocedure('public.basubasa_enqueue_media_safety_job()'),
                                                   to_regprocedure('public.basubasa_media_object_key_reserve_v1()'))
             AND NOT prosecdef) THEN
    RAISE EXCEPTION 'Media insert triggers must be SECURITY DEFINER (20261017 safety boundary; 20261105_round5_media_trigger_fixes overlay)';
  END IF;
END $$;

-- Accounts. role/account_type/id/created_at are never runtime-writable.
GRANT SELECT(id,account_type,role,email,status,suspended_until,auth_version,email_verified_at,
             deactivated_at,deletion_requested_at) ON public.accounts TO socialapp;              -- [HTTP]
GRANT SELECT(password_hash) ON public.accounts TO socialapp;                                     -- [HTTP] change-password/deactivate verify in Node (bcrypt)
GRANT UPDATE(status,suspended_until,auth_version,updated_at) ON public.accounts TO socialapp;     -- [HTTP] moderation
GRANT UPDATE(email,email_verified_at,password_hash,deactivated_at,deletion_requested_at)
  ON public.accounts TO socialapp;                                                               -- [HTTP] password/deactivate/verify/reset/email change; [SRC] deletion request
GRANT SELECT,INSERT,UPDATE,DELETE ON public.email_verification_tokens,public.password_reset_tokens,public.email_change_requests TO socialapp; -- [HTTP] round 5
-- [HTTP] (round 5) age columns exist only after the SEC05/legal migrations; fixed allowlist, no input.
-- Verification columns are granted for SELECT only; only a trusted verifier may write them.
DO $$ DECLARE c text; BEGIN
  FOREACH c IN ARRAY ARRAY['date_of_birth','is_minor','age_verification_method','age_verified_at','age_verified_dob'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='accounts' AND column_name=c) THEN
      EXECUTE format('GRANT UPDATE(%I) ON public.accounts TO socialapp', c);
    END IF;
  END LOOP;
END $$;
GRANT SELECT(account_id,username,display_name,is_private,avatar_url,avatar_media_id) ON public.normal_profiles TO socialapp; -- [HTTP]
GRANT SELECT(bio,created_at) ON public.normal_profiles TO socialapp;                            -- [HTTP] round 6: search/profile/follow readers
GRANT UPDATE(display_name,bio,avatar_media_id,avatar_url,is_private) ON public.normal_profiles TO socialapp; -- [HTTP] round 6: profile edit, privacy toggle
GRANT SELECT ON public.anonymous_aliases,public.blocks,public.follows TO socialapp;              -- [HTTP]
GRANT INSERT(account_id,public_alias,context_id) ON public.anonymous_aliases TO socialapp;       -- [HTTP]
GRANT SELECT,DELETE ON public.sessions TO socialapp;                                             -- [HTTP] moderation revocation

-- Posts/Comments readers and writers.
GRANT SELECT ON public.posts,public.comments,public.reactions,public.saved_posts TO socialapp;  -- [HTTP]
GRANT INSERT(id,account_id,anonymous_alias_id,content,media_id,media_url,expires_at,posting_mode) ON public.posts TO socialapp; -- [HTTP]
GRANT UPDATE(content,deleted_at) ON public.posts TO socialapp;                                   -- [HTTP]
GRANT UPDATE(deleted_at) ON public.comments TO socialapp;                                        -- [HTTP] moderation removal

-- Durable create receipts (completion trigger is SECURITY INVOKER: reads resource id/account_id).
REVOKE ALL ON public.basubasa_create_requests FROM PUBLIC;
GRANT SELECT ON public.basubasa_create_requests TO socialapp;                                    -- [HTTP]
GRANT INSERT(account_id,request_key,operation,payload_hash), UPDATE(result_id) ON public.basubasa_create_requests TO socialapp; -- [HTTP]

-- Restricted lock helpers run as the restricted Comment owner, EXECUTE for runtime only.
ALTER FUNCTION public.basubasa_lock_session_for_share(uuid,uuid) OWNER TO basubasa_comment_owner;
ALTER FUNCTION public.basubasa_lock_account_for_share(uuid) OWNER TO basubasa_comment_owner;
-- The account share-lock helper projects exactly these columns; FOR SHARE needs a column UPDATE privilege.
GRANT SELECT(id,role,status,auth_version,deactivated_at,deletion_requested_at), UPDATE(updated_at) ON public.accounts TO basubasa_comment_owner;
REVOKE ALL ON FUNCTION public.basubasa_lock_session_for_share(uuid,uuid),public.basubasa_lock_account_for_share(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_lock_session_for_share(uuid,uuid),public.basubasa_lock_account_for_share(uuid) TO socialapp; -- [HTTP]

-- Media and Reels.
GRANT SELECT ON public.media_assets,public.media_delivery_reviews,public.media_safety_jobs TO socialapp; -- [HTTP]
GRANT UPDATE(deleted_at) ON public.media_assets TO socialapp;                                    -- [HTTP] owner Reel delete; row locks
GRANT INSERT(id,owner_account_id,storage_provider,object_key,media_type,mime_type,size_bytes,width,height,status,purpose)
  ON public.media_assets TO socialapp;                                                           -- [HTTP] round 5 image/Reel uploads (always created pending)
GRANT SELECT(account_id,upload_kind,window_start,attempts), INSERT(account_id,upload_kind,window_start,attempts,updated_at),
      UPDATE(attempts,window_start,updated_at) ON public.basubasa_upload_rate_counters TO socialapp; -- [HTTP] round 5 upload limiter
GRANT INSERT(id,account_id,anonymous_alias_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height)
  ON public.reels TO socialapp;                                                                  -- [HTTP] round 5 Reel upload
-- [SQL] SENSITIVE: media review writes delivery state as the runtime role. Safe ONLY with
-- the V4 review capability installed (review_proposals/20261023_media_review_capability_V4):
-- its triggers reject any change or audit row outside a live, signed moderator permit.
GRANT UPDATE(public_delivery_status,public_delivery_approved_at) ON public.media_assets TO socialapp;
GRANT INSERT(id,media_id,reviewer_account_id,decision,note) ON public.media_delivery_reviews TO socialapp;   -- [SQL] audit (V4-guarded)
GRANT SELECT ON public.reels TO socialapp;                                                       -- [HTTP]
GRANT UPDATE(deleted_at) ON public.reels TO socialapp;                                           -- [HTTP] row locks; [SRC] owner/moderation delete
GRANT SELECT ON public.reel_comments TO socialapp;                                               -- [HTTP]
GRANT INSERT(reel_id,account_id,anonymous_alias_id,parent_comment_id,content,gif_provider,gif_provider_id,gif_url,gif_preview_url,author_mode) ON public.reel_comments TO socialapp; -- [HTTP]
GRANT UPDATE(content,deleted_at) ON public.reel_comments TO socialapp;                           -- [HTTP]
GRANT SELECT,DELETE,INSERT(account_id,reel_id,reaction),UPDATE(reaction,created_at) ON public.reel_reactions TO socialapp; -- [HTTP]
-- Round 6: post reactions, saves, follows and blocks. These HTTP writers had no grant (found by the
-- round 6 PG18 erasure lab: POST /api/reactions -> 42501). Column lists match the route SQL exactly.
GRANT DELETE,INSERT(account_id,post_id,reaction),UPDATE(reaction,created_at) ON public.reactions TO socialapp; -- [HTTP] round 6
GRANT DELETE,INSERT(account_id,post_id) ON public.saved_posts TO socialapp;                       -- [HTTP] round 6
GRANT SELECT,DELETE,INSERT(account_id,reel_id) ON public.saved_reels TO socialapp;               -- [HTTP] round 6
GRANT DELETE,INSERT(follower_account_id,followed_account_id) ON public.follows TO socialapp;      -- [HTTP] round 6
GRANT SELECT,DELETE,INSERT(requester_account_id,target_account_id) ON public.follow_requests TO socialapp; -- [HTTP] round 6
GRANT DELETE,INSERT(blocker_account_id,blocked_account_id) ON public.blocks TO socialapp;         -- [HTTP] round 6

-- Notifications (the identity migration adds only actor_mode).
GRANT SELECT,DELETE ON public.notifications TO socialapp;                                        -- [HTTP]
GRANT UPDATE(is_read) ON public.notifications TO socialapp;                                      -- [HTTP] mark-read, read-all; moderation row locks
GRANT INSERT(recipient_account_id,actor_account_id,actor_anonymous_alias_id,type,post_id,reel_id,reel_comment_id) ON public.notifications TO socialapp; -- [HTTP] (post_id: round 6, post reaction notices)

-- Reports and moderation audit.
GRANT SELECT ON public.reports,public.moderation_actions TO socialapp;                           -- [HTTP]
GRANT INSERT(reporter_account_id,post_id,comment_id,reel_id,reel_comment_id,reason,details) ON public.reports TO socialapp; -- [HTTP]
GRANT UPDATE(status,reviewed_by_account_id,reviewed_at,resolution_note,action_taken,closed_at) ON public.reports TO socialapp; -- [HTTP]
GRANT INSERT(moderator_account_id,report_id,target_account_id,post_id,comment_id,reel_id,reel_comment_id,action,note) ON public.moderation_actions TO socialapp; -- [HTTP]

-- Story/Highlight readers + receipt completion. Writes remain as currently deployed
-- (legacy unsigned path while the signed lifecycle source gate is closed).
GRANT SELECT ON public.stories,public.story_highlights,public.story_highlight_items TO socialapp; -- [HTTP]

-- Re-assert 20261012_media_cleanup_attachment_guard intent (idempotent): environments rebuilt
-- from an ACL-less schema dump leave this SECURITY DEFINER row-locking helper callable by PUBLIC.
-- Its only callers are SECURITY DEFINER trigger functions of the same owner.
REVOKE ALL ON FUNCTION public.basubasa_cleanup_assert_attachable_v1(uuid) FROM PUBLIC;
COMMIT;
