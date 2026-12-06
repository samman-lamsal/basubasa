-- REVIEW-ONLY candidate. DO NOT execute on production. No worker deployment.
-- PRIVATE PG18 ACCEPTANCE REQUIRED before any runtime grants or activation.
-- A one-use ticket is issued only by a dedicated, separately authorized issuer.
-- The export reader has NO direct SELECT on user data or on ticket records.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
DECLARE v_owner text; v_role text;
BEGIN
 IF to_regclass('public.basubasa_dsr_export_artifacts') IS NULL
 OR to_regclass('public.basubasa_data_subject_requests') IS NULL THEN
  RAISE EXCEPTION 'DSR schema not installed';
 END IF;
 SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO v_owner
 FROM pg_catalog.pg_class c WHERE c.oid='public.basubasa_dsr_export_artifacts'::regclass;
 IF v_owner <> CURRENT_USER OR CURRENT_USER='socialapp' THEN
  RAISE EXCEPTION 'Restricted artifact owner required';
 END IF;
 FOREACH v_role IN ARRAY ARRAY['basubasa_dsr_export_reader','basubasa_dsr_export_authority'] LOOP
   IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=v_role
     AND rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
     AND NOT rolinherit AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'Required restricted DSR role missing: %', v_role;
   END IF;
   IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r
      ON r.oid=m.member WHERE r.rolname=v_role) THEN
    RAISE EXCEPTION 'DSR login must not inherit memberships: %', v_role;
   END IF;
   IF pg_catalog.pg_has_role(v_role,CURRENT_USER,'MEMBER') THEN
    RAISE EXCEPTION 'DSR login must not assume owner role';
   END IF;
 END LOOP;
 IF pg_catalog.pg_has_role('basubasa_dsr_export_reader', 'basubasa_dsr_export_authority','MEMBER')
    OR pg_catalog.pg_has_role('basubasa_dsr_export_authority','basubasa_dsr_export_reader','MEMBER') THEN
   RAISE EXCEPTION 'DSR reader/issuer role must be independent';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp')
    AND (pg_catalog.pg_has_role('socialapp',CURRENT_USER,'MEMBER')
      OR pg_catalog.pg_has_role('socialapp','basubasa_dsr_export_authority','MEMBER')
      OR pg_catalog.pg_has_role('socialapp','basubasa_dsr_export_reader','MEMBER')) THEN
   RAISE EXCEPTION 'Web role must not be able to assume DSR privileged roles';
 END IF;
 -- No SELECT grant to either caller. SECURITY DEFINER alone accesses explicit projections.
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.accounts','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on accounts'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.normal_profiles','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on normal_profiles'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.anonymous_aliases','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on anonymous_aliases'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.posts','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on posts'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.comments','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on comments'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reels','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reels'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reel_comments','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reel_comments'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.stories','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on stories'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.story_highlights','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on story_highlights'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.story_highlight_items','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on story_highlight_items'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reactions','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reactions'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reel_reactions','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reel_reactions'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.saved_posts','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on saved_posts'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.saved_reels','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on saved_reels'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.follows','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on follows'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.follow_requests','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on follow_requests'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.blocks','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on blocks'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.notifications','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on notifications'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.media_assets','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on media_assets'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.story_views','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on story_views'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.basubasa_consent_records','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on basubasa_consent_records'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.basubasa_data_subject_requests','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on basubasa_data_subject_requests'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reports','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reports'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.basubasa_illegal_content_reports','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on basubasa_illegal_content_reports'; END IF;
 -- The restricted definer owner must have precisely reviewed column access.
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','account_type','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.account_type'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','email','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.email'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','status','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.status'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','updated_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.updated_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','email_verified_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.email_verified_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','deactivated_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.deactivated_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.accounts','deletion_requested_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on accounts.deletion_requested_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','username','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.username'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','display_name','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.display_name'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','bio','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.bio'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','avatar_url','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.avatar_url'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','avatar_media_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.avatar_media_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.normal_profiles','is_private','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on normal_profiles.is_private'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.anonymous_aliases','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on anonymous_aliases.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.anonymous_aliases','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on anonymous_aliases.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.anonymous_aliases','public_alias','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on anonymous_aliases.public_alias'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.anonymous_aliases','context_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on anonymous_aliases.context_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.anonymous_aliases','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on anonymous_aliases.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','anonymous_alias_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.anonymous_alias_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','content','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.content'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','expires_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.expires_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','media_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.media_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.posts','posting_mode','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on posts.posting_mode'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','post_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.post_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','anonymous_alias_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.anonymous_alias_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','parent_comment_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.parent_comment_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','content','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.content'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.comments','author_mode','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on comments.author_mode'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','anonymous_alias_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.anonymous_alias_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','video_media_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.video_media_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','thumbnail_media_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.thumbnail_media_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','caption','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.caption'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','duration_ms','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.duration_ms'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','width','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.width'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','height','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.height'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reels','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reels.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','reel_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.reel_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','anonymous_alias_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.anonymous_alias_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','parent_comment_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.parent_comment_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','content','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.content'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','gif_provider','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.gif_provider'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','gif_provider_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.gif_provider_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_comments','author_mode','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_comments.author_mode'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','media_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.media_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','caption','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.caption'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','audience','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.audience'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','expires_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.expires_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.stories','duration_ms','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on stories.duration_ms'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlights','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlights.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlights','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlights.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlights','title','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlights.title'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlights','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlights.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlights','updated_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlights.updated_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlights','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlights.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlight_items','highlight_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlight_items.highlight_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlight_items','story_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlight_items.story_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlight_items','position','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlight_items.position'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_highlight_items','added_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_highlight_items.added_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reactions','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reactions.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reactions','post_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reactions.post_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reactions','reaction','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reactions.reaction'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reactions','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reactions.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_reactions','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_reactions.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_reactions','reel_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_reactions.reel_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_reactions','reaction','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_reactions.reaction'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reel_reactions','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reel_reactions.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.saved_posts','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on saved_posts.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.saved_posts','post_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on saved_posts.post_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.saved_posts','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on saved_posts.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.saved_reels','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on saved_reels.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.saved_reels','reel_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on saved_reels.reel_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.saved_reels','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on saved_reels.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.follows','follower_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on follows.follower_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.follows','followed_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on follows.followed_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.follows','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on follows.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.follow_requests','requester_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on follow_requests.requester_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.follow_requests','target_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on follow_requests.target_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.follow_requests','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on follow_requests.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.blocks','blocker_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on blocks.blocker_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.blocks','blocked_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on blocks.blocked_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.blocks','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on blocks.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','recipient_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.recipient_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','type','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.type'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','post_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.post_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','comment_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.comment_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','is_read','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.is_read'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','reel_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.reel_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.notifications','reel_comment_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on notifications.reel_comment_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','owner_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.owner_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','media_type','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.media_type'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','mime_type','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.mime_type'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','size_bytes','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.size_bytes'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','width','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.width'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','height','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.height'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','status','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.status'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','deleted_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.deleted_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','purpose','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.purpose'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.media_assets','public_delivery_status','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on media_assets.public_delivery_status'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_views','story_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_views.story_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_views','viewer_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_views.viewer_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.story_views','first_viewed_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on story_views.first_viewed_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','consent_purpose','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.consent_purpose'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','consent_version','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.consent_version'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','action','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.action'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','method','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.method'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_consent_records','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_consent_records.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','request_type','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.request_type'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','status','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.status'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','scope_description','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.scope_description'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','decision_note','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.decision_note'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','deadline_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.deadline_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','processed_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.processed_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_data_subject_requests','updated_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_data_subject_requests.updated_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','reporter_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.reporter_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','post_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.post_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','comment_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.comment_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','reel_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.reel_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','reel_comment_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.reel_comment_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','reason','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.reason'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','details','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.details'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','status','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.status'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','reviewed_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.reviewed_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.reports','action_taken','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on reports.action_taken'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','reporter_account_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.reporter_account_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','target_type','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.target_type'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','target_id','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.target_id'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','illegality_category','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.illegality_category'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','explanation','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.explanation'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','legal_reference','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.legal_reference'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','status','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.status'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','decision_note','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.decision_note'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','created_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.created_at'; END IF;
 IF NOT pg_catalog.has_column_privilege(CURRENT_USER,'public.basubasa_illegal_content_reports','processed_at','SELECT') THEN RAISE EXCEPTION 'Gateway owner lacks SELECT on basubasa_illegal_content_reports.processed_at'; END IF;
END $preflight$;

CREATE TABLE public.basubasa_dsr_export_read_tickets (
  ticket_hash bytea PRIMARY KEY CHECK(octet_length(ticket_hash)=32),
  request_id uuid NOT NULL REFERENCES public.basubasa_data_subject_requests(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT dsr_read_ticket_short_ttl CHECK(expires_at>issued_at AND expires_at<=issued_at+INTERVAL '120 seconds')
);
CREATE UNIQUE INDEX basubasa_dsr_one_unconsumed_read_ticket
  ON public.basubasa_dsr_export_read_tickets(request_id) WHERE consumed_at IS NULL;
REVOKE ALL ON public.basubasa_dsr_export_read_tickets FROM PUBLIC;
REVOKE ALL ON public.basubasa_dsr_export_read_tickets FROM basubasa_dsr_export_reader, basubasa_dsr_export_authority;
GRANT USAGE ON SCHEMA public TO basubasa_dsr_export_reader, basubasa_dsr_export_authority;

CREATE FUNCTION public.basubasa_dsr_issue_scoped_read_ticket(
 p_request_id uuid, p_account_id uuid, p_ticket bytea
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $func$
DECLARE v_req public.basubasa_data_subject_requests%ROWTYPE; v_now timestamptz;
BEGIN
 IF session_user <> 'basubasa_dsr_export_authority' THEN
  RAISE EXCEPTION 'Dedicated DSR issuer login required' USING ERRCODE='42501';
 END IF;
 IF p_request_id IS NULL OR p_account_id IS NULL OR p_ticket IS NULL
   OR octet_length(p_ticket)<>32 THEN
  RAISE EXCEPTION 'Invalid DSR reader ticket input' USING ERRCODE='22023';
 END IF;
 SELECT * INTO v_req FROM public.basubasa_data_subject_requests
 WHERE id=p_request_id FOR UPDATE;
 IF NOT FOUND OR v_req.account_id<>p_account_id OR v_req.request_type NOT IN ('access','portability')
   OR v_req.status<>'processing' THEN
  RAISE EXCEPTION 'DSR request not authorized' USING ERRCODE='42501';
 END IF;
 v_now:=clock_timestamp();
 -- The request row is already locked. Remove only unused, expired tickets
 -- for this request so a failed/abandoned read cannot permanently block reissue.
 DELETE FROM public.basubasa_dsr_export_read_tickets
   WHERE request_id=p_request_id AND consumed_at IS NULL AND expires_at<=v_now;
 INSERT INTO public.basubasa_dsr_export_read_tickets(ticket_hash,request_id,account_id,issued_at,expires_at)
 VALUES (pg_catalog.sha256(p_ticket),p_request_id,p_account_id,v_now,v_now+INTERVAL '120 seconds');
 RETURN true;
END $func$;
REVOKE ALL ON FUNCTION public.basubasa_dsr_issue_scoped_read_ticket(uuid,uuid,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_dsr_issue_scoped_read_ticket(uuid,uuid,bytea)
 TO basubasa_dsr_export_authority;

CREATE FUNCTION public.basubasa_dsr_read_scoped_snapshot(
 p_request_id uuid,p_account_id uuid,p_ticket bytea
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $func$
DECLARE v_req public.basubasa_data_subject_requests%ROWTYPE;
        v_rows jsonb; v_datasets jsonb := '{}'::jsonb; v_result jsonb;
        v_consumed bytea;
BEGIN
 IF session_user <> 'basubasa_dsr_export_reader' THEN
  RAISE EXCEPTION 'Dedicated DSR reader login required' USING ERRCODE='42501';
 END IF;
 IF p_request_id IS NULL OR p_account_id IS NULL OR p_ticket IS NULL
   OR octet_length(p_ticket)<>32 THEN
  RAISE EXCEPTION 'Invalid DSR reader ticket input' USING ERRCODE='22023';
 END IF;
 SELECT * INTO v_req FROM public.basubasa_data_subject_requests
 WHERE id=p_request_id FOR UPDATE;
 IF NOT FOUND OR v_req.account_id<>p_account_id OR v_req.request_type NOT IN ('access','portability')
    OR v_req.status<>'processing' THEN
  RAISE EXCEPTION 'DSR request no longer authorized' USING ERRCODE='42501';
 END IF;
 UPDATE public.basubasa_dsr_export_read_tickets
   SET consumed_at=clock_timestamp()
   WHERE ticket_hash=pg_catalog.sha256(p_ticket) AND request_id=p_request_id
     AND account_id=p_account_id AND consumed_at IS NULL AND expires_at>clock_timestamp()
   RETURNING ticket_hash INTO v_consumed;
 IF v_consumed IS NULL THEN
  RAISE EXCEPTION 'DSR ticket expired or already consumed' USING ERRCODE='42501';
 END IF;
 -- Recheck direct role leakage at use time, even if grants changed after migration.
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.accounts','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on accounts'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.normal_profiles','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on normal_profiles'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.anonymous_aliases','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on anonymous_aliases'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.posts','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on posts'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.comments','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on comments'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reels','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reels'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reel_comments','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reel_comments'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.stories','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on stories'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.story_highlights','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on story_highlights'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.story_highlight_items','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on story_highlight_items'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reactions','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reactions'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reel_reactions','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reel_reactions'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.saved_posts','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on saved_posts'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.saved_reels','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on saved_reels'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.follows','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on follows'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.follow_requests','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on follow_requests'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.blocks','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on blocks'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.notifications','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on notifications'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.media_assets','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on media_assets'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.story_views','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on story_views'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.basubasa_consent_records','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on basubasa_consent_records'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.basubasa_data_subject_requests','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on basubasa_data_subject_requests'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.reports','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on reports'; END IF;
 IF pg_catalog.has_any_column_privilege('basubasa_dsr_export_reader','public.basubasa_illegal_content_reports','SELECT') THEN RAISE EXCEPTION 'Reader has direct SELECT on basubasa_illegal_content_reports'; END IF;
 -- ALL projections are compile-time constants from pinned Stage 5A CATEGORY_PLAN.
 -- The definer reads only explicitly enumerated columns, not SELECT * into the export.
  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_type", t."email", t."status", t."created_at", t."updated_at", t."email_verified_at", t."deactivated_at", t."deletion_requested_at" FROM public."accounts" t
        WHERE id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('account',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."account_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."account_id", t."username", t."display_name", t."bio", t."avatar_url", t."created_at", t."avatar_media_id", t."is_private" FROM public."normal_profiles" t
        WHERE account_id=p_account_id ORDER BY account_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('profile',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."public_alias", t."context_id", t."created_at" FROM public."anonymous_aliases" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('anonymous_aliases',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."anonymous_alias_id", t."content", t."created_at", t."expires_at", t."deleted_at", t."media_id", t."posting_mode" FROM public."posts" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('posts',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."post_id", t."account_id", t."anonymous_alias_id", t."parent_comment_id", t."content", t."created_at", t."deleted_at", t."author_mode" FROM public."comments" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('post_comments',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."anonymous_alias_id", t."video_media_id", t."thumbnail_media_id", t."caption", t."duration_ms", t."width", t."height", t."created_at", t."deleted_at" FROM public."reels" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('reels',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."reel_id", t."account_id", t."anonymous_alias_id", t."parent_comment_id", t."content", t."created_at", t."deleted_at", t."gif_provider", t."gif_provider_id", t."author_mode" FROM public."reel_comments" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('reel_comments',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."media_id", t."caption", t."audience", t."created_at", t."expires_at", t."deleted_at", t."duration_ms" FROM public."stories" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('stories',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."title", t."created_at", t."updated_at", t."deleted_at" FROM public."story_highlights" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('highlights',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."highlight_id", s."story_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."highlight_id", t."story_id", t."position", t."added_at" FROM public."story_highlight_items" t
        WHERE EXISTS (SELECT 1 FROM public.story_highlights h WHERE h.id=t.highlight_id AND h.account_id=p_account_id) ORDER BY highlight_id, story_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('highlight_items',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."post_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."account_id", t."post_id", t."reaction", t."created_at" FROM public."reactions" t
        WHERE account_id=p_account_id ORDER BY post_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('likes_dislikes',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."reel_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."account_id", t."reel_id", t."reaction", t."created_at" FROM public."reel_reactions" t
        WHERE account_id=p_account_id ORDER BY reel_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('reel_likes_dislikes',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."post_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."account_id", t."post_id", t."created_at" FROM public."saved_posts" t
        WHERE account_id=p_account_id ORDER BY post_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('saved_posts',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."reel_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."account_id", t."reel_id", t."created_at" FROM public."saved_reels" t
        WHERE account_id=p_account_id ORDER BY reel_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('saved_reels',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."followed_account_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."follower_account_id", t."followed_account_id", t."created_at" FROM public."follows" t
        WHERE follower_account_id=p_account_id ORDER BY followed_account_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('following',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."target_account_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."requester_account_id", t."target_account_id", t."created_at" FROM public."follow_requests" t
        WHERE requester_account_id=p_account_id ORDER BY target_account_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('follow_requests_sent',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."blocked_account_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."blocker_account_id", t."blocked_account_id", t."created_at" FROM public."blocks" t
        WHERE blocker_account_id=p_account_id ORDER BY blocked_account_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('blocked_accounts',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."recipient_account_id", t."type", t."post_id", t."comment_id", t."is_read", t."created_at", t."reel_id", t."reel_comment_id" FROM public."notifications" t
        WHERE recipient_account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('received_notifications',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."owner_account_id", t."media_type", t."mime_type", t."size_bytes", t."width", t."height", t."status", t."created_at", t."deleted_at", t."purpose", t."public_delivery_status" FROM public."media_assets" t
        WHERE owner_account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('uploaded_media',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."story_id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."story_id", t."viewer_account_id", t."first_viewed_at" FROM public."story_views" t
        WHERE viewer_account_id=p_account_id ORDER BY story_id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('story_views_made',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."consent_purpose", t."consent_version", t."action", t."method", t."created_at" FROM public."basubasa_consent_records" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('privacy_consents',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."account_id", t."request_type", t."status", t."scope_description", t."decision_note", t."deadline_at", t."processed_at", t."created_at", t."updated_at" FROM public."basubasa_data_subject_requests" t
        WHERE account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('dsr_requests',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."reporter_account_id", t."post_id", t."comment_id", t."reel_id", t."reel_comment_id", t."reason", t."details", t."status", t."created_at", t."reviewed_at", t."action_taken" FROM public."reports" t
        WHERE reporter_account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('user_reports',v_rows);

  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s."id"), '[]'::jsonb) INTO v_rows
  FROM (SELECT t."id", t."reporter_account_id", t."target_type", t."target_id", t."illegality_category", t."explanation", t."legal_reference", t."status", t."decision_note", t."created_at", t."processed_at" FROM public."basubasa_illegal_content_reports" t
        WHERE reporter_account_id=p_account_id ORDER BY id LIMIT 2501) s;
  IF jsonb_array_length(v_rows)>2500 THEN
    RAISE EXCEPTION 'DSR dataset exceeds safe bound' USING ERRCODE='22023';
  END IF;
  v_datasets := v_datasets || jsonb_build_object('illegal_reports_submitted',v_rows);

 v_result:=jsonb_build_object('requestId',p_request_id,'accountId',p_account_id,
   'coverage','scoped_core_only_not_full','datasets',v_datasets);
 IF octet_length(convert_to(v_result::text,'UTF8'))>4194304 THEN
   RAISE EXCEPTION 'Scoped snapshot exceeds 4 MiB' USING ERRCODE='22023';
 END IF;
 RETURN v_result;
END $func$;
REVOKE ALL ON FUNCTION public.basubasa_dsr_read_scoped_snapshot(uuid,uuid,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_dsr_read_scoped_snapshot(uuid,uuid,bytea)
 TO basubasa_dsr_export_reader;
COMMIT;
