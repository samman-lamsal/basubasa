-- Rollback for 20261105_runtime_social_privileges_REVIEW_ONLY.sql (REVIEW ONLY).
-- Revokes only privileges this candidate introduced. Grants shared with earlier migrations
-- are deliberately NOT revoked (privileges are not reference-counted): lock-helper EXECUTE
-- (20261023), posts INSERT(posting_mode) and reel_comments INSERT(author_mode) (20261102).
-- Lock-helper ownership is left as is (the prior owner is deployment-specific). Revoke the
-- delivery-state grant FIRST so the runtime can never hold it without the V4 capability.
BEGIN;
REVOKE UPDATE(public_delivery_status,public_delivery_approved_at) ON public.media_assets FROM socialapp;
REVOKE INSERT(id,media_id,reviewer_account_id,decision,note) ON public.media_delivery_reviews FROM socialapp;
REVOKE INSERT(id,owner_account_id,storage_provider,object_key,media_type,mime_type,size_bytes,width,height,status,purpose) ON public.media_assets FROM socialapp;
REVOKE UPDATE(deleted_at) ON public.media_assets FROM socialapp;
REVOKE SELECT ON public.media_assets,public.media_delivery_reviews,public.media_safety_jobs FROM socialapp;
REVOKE INSERT(id,account_id,anonymous_alias_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height) ON public.reels FROM socialapp;
REVOKE UPDATE(deleted_at) ON public.reels FROM socialapp;
REVOKE INSERT(reel_id,account_id,anonymous_alias_id,parent_comment_id,content,gif_provider,gif_provider_id,gif_url,gif_preview_url) ON public.reel_comments FROM socialapp;
REVOKE UPDATE(content,deleted_at) ON public.reel_comments FROM socialapp;
REVOKE SELECT,DELETE,INSERT(account_id,reel_id,reaction),UPDATE(reaction,created_at) ON public.reel_reactions FROM socialapp;
REVOKE UPDATE(is_read) ON public.notifications FROM socialapp;
REVOKE INSERT(recipient_account_id,actor_account_id,actor_anonymous_alias_id,type,post_id,reel_id,reel_comment_id) ON public.notifications FROM socialapp;
REVOKE DELETE,INSERT(account_id,post_id,reaction),UPDATE(reaction,created_at) ON public.reactions FROM socialapp;
REVOKE DELETE,INSERT(account_id,post_id) ON public.saved_posts FROM socialapp;
REVOKE SELECT,DELETE,INSERT(account_id,reel_id) ON public.saved_reels FROM socialapp;
REVOKE DELETE,INSERT(follower_account_id,followed_account_id) ON public.follows FROM socialapp;
REVOKE SELECT,DELETE,INSERT(requester_account_id,target_account_id) ON public.follow_requests FROM socialapp;
REVOKE DELETE,INSERT(blocker_account_id,blocked_account_id) ON public.blocks FROM socialapp;
REVOKE SELECT(bio,created_at), UPDATE(display_name,bio,avatar_media_id,avatar_url,is_private) ON public.normal_profiles FROM socialapp;
REVOKE INSERT(reporter_account_id,post_id,comment_id,reel_id,reel_comment_id,reason,details) ON public.reports FROM socialapp;
REVOKE UPDATE(status,reviewed_by_account_id,reviewed_at,resolution_note,action_taken,closed_at) ON public.reports FROM socialapp;
REVOKE INSERT(moderator_account_id,report_id,target_account_id,post_id,comment_id,reel_id,reel_comment_id,action,note) ON public.moderation_actions FROM socialapp;
REVOKE SELECT(account_id,upload_kind,window_start,attempts), INSERT(account_id,upload_kind,window_start,attempts,updated_at), UPDATE(attempts,window_start,updated_at) ON public.basubasa_upload_rate_counters FROM socialapp;
REVOKE SELECT,INSERT,UPDATE,DELETE ON public.email_verification_tokens,public.password_reset_tokens,public.email_change_requests FROM socialapp;
REVOKE UPDATE(status,suspended_until,auth_version,updated_at) ON public.accounts FROM socialapp;
REVOKE UPDATE(email,email_verified_at,password_hash,deactivated_at,deletion_requested_at) ON public.accounts FROM socialapp;
REVOKE SELECT(password_hash) ON public.accounts FROM socialapp;
COMMIT;
