-- 20261107 DSR EXPORT READER GRANTS (REVIEW ONLY; round 7).
-- Column-exact SELECT for the dedicated read-only snapshot collector login
-- (backend/services/dsrAccountSnapshotV1.js CATEGORY_PLAN, generated from source). No writes, no
-- table-level SELECT, no membership. Where a table has RLS, a SELECT-only policy bounded by the
-- column grants is added. Provisioning the LOGIN itself (SCRAM, NOINHERIT, CONNECT) is a deployment step.
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='basubasa_dsr_export_reader' AND rolcanlogin AND NOT rolsuper
     AND NOT rolinherit AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb) THEN
    RAISE EXCEPTION 'Restricted DSR reader LOGIN missing' USING ERRCODE='55000';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname='basubasa_dsr_export_reader') THEN
    RAISE EXCEPTION 'DSR reader must not be a member of any role' USING ERRCODE='55000';
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO basubasa_dsr_export_reader;
GRANT SELECT(account_type,created_at,deactivated_at,deletion_requested_at,email,email_verified_at,id,status,updated_at) ON public.accounts TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,avatar_media_id,avatar_url,bio,created_at,display_name,is_private,username) ON public.normal_profiles TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,context_id,created_at,id,public_alias) ON public.anonymous_aliases TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,anonymous_alias_id,content,created_at,deleted_at,expires_at,id,media_id,posting_mode) ON public.posts TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,anonymous_alias_id,author_mode,content,created_at,deleted_at,id,parent_comment_id,post_id) ON public.comments TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,anonymous_alias_id,caption,created_at,deleted_at,duration_ms,height,id,thumbnail_media_id,video_media_id,width) ON public.reels TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,anonymous_alias_id,author_mode,content,created_at,deleted_at,gif_provider,gif_provider_id,id,parent_comment_id,reel_id) ON public.reel_comments TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,audience,caption,created_at,deleted_at,duration_ms,expires_at,id,media_id) ON public.stories TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,created_at,deleted_at,id,title,updated_at) ON public.story_highlights TO basubasa_dsr_export_reader;
GRANT SELECT(added_at,highlight_id,position,story_id) ON public.story_highlight_items TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,created_at,post_id,reaction) ON public.reactions TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,created_at,reaction,reel_id) ON public.reel_reactions TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,created_at,post_id) ON public.saved_posts TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,created_at,reel_id) ON public.saved_reels TO basubasa_dsr_export_reader;
GRANT SELECT(created_at,followed_account_id,follower_account_id) ON public.follows TO basubasa_dsr_export_reader;
GRANT SELECT(created_at,requester_account_id,target_account_id) ON public.follow_requests TO basubasa_dsr_export_reader;
GRANT SELECT(blocked_account_id,blocker_account_id,created_at) ON public.blocks TO basubasa_dsr_export_reader;
GRANT SELECT(comment_id,created_at,id,is_read,post_id,recipient_account_id,reel_comment_id,reel_id,type) ON public.notifications TO basubasa_dsr_export_reader;
GRANT SELECT(created_at,deleted_at,height,id,media_type,mime_type,owner_account_id,public_delivery_status,purpose,size_bytes,status,width) ON public.media_assets TO basubasa_dsr_export_reader;
GRANT SELECT(first_viewed_at,story_id,viewer_account_id) ON public.story_views TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,action,consent_purpose,consent_version,created_at,id,method) ON public.basubasa_consent_records TO basubasa_dsr_export_reader;
GRANT SELECT(account_id,created_at,deadline_at,decision_note,id,processed_at,request_type,scope_description,status,updated_at) ON public.basubasa_data_subject_requests TO basubasa_dsr_export_reader;
GRANT SELECT(action_taken,comment_id,created_at,details,id,post_id,reason,reel_comment_id,reel_id,reporter_account_id,reviewed_at,status) ON public.reports TO basubasa_dsr_export_reader;
GRANT SELECT(created_at,decision_note,explanation,id,illegality_category,legal_reference,processed_at,reporter_account_id,status,target_id,target_type) ON public.basubasa_illegal_content_reports TO basubasa_dsr_export_reader;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['accounts','normal_profiles','anonymous_aliases','posts','comments','reels','reel_comments','stories','story_highlights','story_highlight_items','reactions','reel_reactions','saved_posts','saved_reels','follows','follow_requests','blocks','notifications','media_assets','story_views','basubasa_consent_records','basubasa_data_subject_requests','reports','basubasa_illegal_content_reports'] LOOP
    IF (SELECT relrowsecurity FROM pg_class WHERE oid=('public.'||t)::regclass)
       AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t AND policyname='basubasa_dsr_reader_select') THEN
      EXECUTE format('CREATE POLICY basubasa_dsr_reader_select ON public.%I FOR SELECT TO basubasa_dsr_export_reader USING (true)', t);
    END IF;
  END LOOP;
END $$;
COMMIT;
