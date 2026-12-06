-- Signed Story/Highlight lifecycle SQL completion candidate.
-- Disposable PG18 only; no production role or release switch is changed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
  IF current_database() <> 'basubasa_completion_lab'
     OR inet_server_addr() IS NOT NULL
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
  THEN RAISE EXCEPTION 'Disposable private PostgreSQL 18 lab required'; END IF;
  IF to_regrole('basubasa_story_lifecycle_owner') IS NULL OR to_regrole('socialapp') IS NULL
  THEN RAISE EXCEPTION 'Story lifecycle roles are required'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relname='accounts' AND c.relrowsecurity
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relname='media_assets' AND c.relrowsecurity
  ) THEN RAISE EXCEPTION 'Account/media RLS lock boundaries are required'; END IF;
END;
$guard$;

CREATE SCHEMA IF NOT EXISTS basubasa_story_lifecycle_private;
ALTER SCHEMA basubasa_story_lifecycle_private OWNER TO basubasa_story_lifecycle_owner;
REVOKE ALL ON SCHEMA basubasa_story_lifecycle_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS basubasa_story_lifecycle_private.proof_key(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  secret bytea NOT NULL CHECK(octet_length(secret)=32)
);
CREATE TABLE IF NOT EXISTS basubasa_story_lifecycle_private.audit(
  request_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL,
  operation text NOT NULL,
  target_id uuid,
  secondary_id uuid,
  payload_sha256 text NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE basubasa_story_lifecycle_private.proof_key OWNER TO basubasa_story_lifecycle_owner;
ALTER TABLE basubasa_story_lifecycle_private.audit OWNER TO basubasa_story_lifecycle_owner;
REVOKE ALL ON ALL TABLES IN SCHEMA basubasa_story_lifecycle_private FROM PUBLIC,socialapp;
GRANT USAGE ON SCHEMA public TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,account_type,status,auth_version,email_verified_at,deactivated_at,deletion_requested_at,suspended_until)
  ON public.accounts TO basubasa_story_lifecycle_owner;
GRANT UPDATE(updated_at) ON public.accounts TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,account_id,revoked_at,expires_at) ON public.sessions TO basubasa_story_lifecycle_owner;
GRANT UPDATE(revoked_at) ON public.sessions TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,owner_account_id,storage_provider,media_type,mime_type,object_key,size_bytes,status,deleted_at,purpose,public_delivery_status,public_delivery_approved_at,width,height)
  ON public.media_assets TO basubasa_story_lifecycle_owner;
GRANT UPDATE(deleted_at) ON public.media_assets TO basubasa_story_lifecycle_owner;
GRANT SELECT(media_id,owner_account_id,duration_ms,width,height) ON public.story_video_uploads TO basubasa_story_lifecycle_owner;
GRANT SELECT(media_id,status,completed_at,last_error_code,model_provider,result_summary) ON public.media_safety_jobs TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,media_id,decision,created_at) ON public.media_delivery_reviews TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,media_id) ON public.posts TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,video_media_id,thumbnail_media_id) ON public.reels TO basubasa_story_lifecycle_owner;
GRANT SELECT(account_id,avatar_media_id) ON public.normal_profiles TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,account_id,media_id,caption,audience,created_at,expires_at,deleted_at,duration_ms) ON public.stories TO basubasa_story_lifecycle_owner;
GRANT UPDATE(deleted_at) ON public.stories TO basubasa_story_lifecycle_owner;
GRANT INSERT(account_id,media_id,caption,duration_ms) ON public.stories TO basubasa_story_lifecycle_owner;
GRANT SELECT(id,account_id,title,created_at,updated_at,deleted_at) ON public.story_highlights TO basubasa_story_lifecycle_owner;
GRANT UPDATE(deleted_at,updated_at,title) ON public.story_highlights TO basubasa_story_lifecycle_owner;
GRANT INSERT(account_id,title) ON public.story_highlights TO basubasa_story_lifecycle_owner;
GRANT SELECT(highlight_id,story_id,position) ON public.story_highlight_items TO basubasa_story_lifecycle_owner;
GRANT INSERT(highlight_id,story_id,position) ON public.story_highlight_items TO basubasa_story_lifecycle_owner;
GRANT DELETE ON public.story_highlight_items TO basubasa_story_lifecycle_owner;
GRANT INSERT ON basubasa_story_lifecycle_private.audit TO basubasa_story_lifecycle_owner;

CREATE OR REPLACE FUNCTION public.basubasa_story_media_eligible_v1(p_media uuid,p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(
   SELECT 1 FROM public.media_assets m
   JOIN public.media_safety_jobs j ON j.media_id=m.id
   WHERE m.id=p_media AND m.owner_account_id=p_actor AND m.deleted_at IS NULL AND m.status='ready'
     AND m.storage_provider='r2' AND m.media_type='image' AND m.purpose='post'
     AND m.mime_type='image/webp' AND m.object_key='posts/images/'||m.id::text||'.webp'
     AND m.size_bytes BETWEEN 1 AND 10000000 AND j.status='clear' AND j.completed_at IS NOT NULL
     AND j.last_error_code IS NULL AND j.model_provider='openai'
     AND j.result_summary->>'content_sha256' ~ '^[a-f0-9]{64}$'
     AND j.result_summary->>'flagged'='false'
     AND jsonb_typeof(j.result_summary->'triggered_categories')='array'
     AND jsonb_array_length(j.result_summary->'triggered_categories')=0
      AND m.public_delivery_status='approved' AND m.public_delivery_approved_at IS NOT NULL
      AND (SELECT r.decision FROM public.media_delivery_reviews r WHERE r.media_id=m.id
           ORDER BY r.created_at DESC,r.id DESC LIMIT 1)='approve'
 );
$$;

CREATE OR REPLACE FUNCTION public.basubasa_story_lifecycle_v1(p_body text,p_mac text,p_payload text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE k bytea; b jsonb; d jsonb; op text; actor uuid; sid uuid; auth_version integer; req_id uuid; exp bigint;
 target uuid; secondary uuid; value text; hash text; a record; s record; h record; m record;
 slot smallint; affected uuid; duration integer; result jsonb; inserted integer;
BEGIN
 IF p_body IS NULL OR p_payload IS NULL OR octet_length(p_body)>2048 OR octet_length(p_payload)>4096 THEN RAISE EXCEPTION 'Invalid lifecycle proof' USING ERRCODE='28000'; END IF;
 SELECT secret INTO k FROM basubasa_story_lifecycle_private.proof_key WHERE singleton=true;
 IF k IS NULL OR p_mac IS NULL OR length(p_mac)<>64 OR p_mac !~ '^[0-9a-f]{64}$'
    OR encode(public.hmac(convert_to(p_body,'UTF8'),k,'sha256'),'hex')<>lower(p_mac)
 THEN RAISE EXCEPTION 'Invalid lifecycle proof' USING ERRCODE='28000'; END IF;
  BEGIN
    b:=p_body::jsonb; d:=p_payload::jsonb;
    IF jsonb_typeof(b)<>'array' OR jsonb_array_length(b)<>8 OR b->>0 IS DISTINCT FROM 'basubasa-attachment-v1'
       OR b->>1 IS DISTINCT FROM 'story' OR jsonb_typeof(d)<>'array' OR jsonb_array_length(d)<>5
       OR d->>0 IS DISTINCT FROM 'basubasa-story-lifecycle-v1'
       OR jsonb_typeof(b->2)<>'string' OR jsonb_typeof(b->3)<>'string'
       OR jsonb_typeof(b->4)<>'number' OR b->>4 !~ '^[0-9]+$'
       OR jsonb_typeof(b->5)<>'string' OR jsonb_typeof(b->6)<>'string'
       OR b->>6 !~ '^[0-9a-f]{64}$' OR jsonb_typeof(b->7)<>'number' OR b->>7 !~ '^[0-9]+$'
    THEN RAISE EXCEPTION 'Invalid lifecycle payload' USING ERRCODE='28000'; END IF;
    actor:=(b->>2)::uuid; sid:=(b->>3)::uuid; auth_version:=(b->>4)::integer;
    req_id:=(b->>5)::uuid; exp:=(b->>7)::bigint;
    op:=d->>1; target:=(d->>2)::uuid; secondary:=(d->>3)::uuid; value:=d->>4;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format
  THEN RAISE EXCEPTION 'Invalid lifecycle payload' USING ERRCODE='28000'; END;
 hash:=encode(public.digest(convert_to(p_payload,'UTF8'),'sha256'),'hex');
 IF b->>6 IS DISTINCT FROM hash OR exp<=floor(extract(epoch FROM clock_timestamp()))::bigint
    OR exp>floor(extract(epoch FROM clock_timestamp()))::bigint+30 OR op NOT IN
      ('story_create','story_delete','highlight_create','highlight_add','highlight_remove','highlight_delete','highlight_rename')
 THEN RAISE EXCEPTION 'Invalid lifecycle scope' USING ERRCODE='28000'; END IF;
  IF EXISTS(SELECT 1 FROM basubasa_story_lifecycle_private.audit audit_row WHERE audit_row.request_id=req_id)
 THEN RETURN jsonb_build_object('status',409,'body',jsonb_build_object('success',false,'error','Request already used')); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('basubasa:story-account:v2:'||actor::text,715031));
  SELECT x.account_type,x.status,x.auth_version,x.email_verified_at,x.deactivated_at,x.deletion_requested_at,x.suspended_until INTO a
    FROM public.accounts x WHERE x.id=actor FOR UPDATE;
  IF NOT FOUND OR a.account_type<>'normal' OR a.status<>'active' OR a.email_verified_at IS NULL
     OR a.auth_version IS DISTINCT FROM auth_version OR a.deactivated_at IS NOT NULL OR a.deletion_requested_at IS NOT NULL
    OR (a.suspended_until IS NOT NULL AND a.suspended_until>clock_timestamp()) THEN
   RETURN jsonb_build_object('status',401,'body',jsonb_build_object('success',false,'error','Mutation authorization is no longer valid'));
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.sessions WHERE id=sid AND account_id=actor AND revoked_at IS NULL AND expires_at>clock_timestamp())
 THEN RETURN jsonb_build_object('status',401,'body',jsonb_build_object('success',false,'error','Mutation authorization is no longer valid')); END IF;
 IF op='story_create' THEN
   SELECT id,media_type,mime_type INTO m FROM public.media_assets WHERE id=target AND owner_account_id=actor FOR UPDATE;
   IF NOT FOUND OR NOT public.basubasa_story_media_eligible_v1(target,actor) THEN
     RETURN jsonb_build_object('status',422,'body',jsonb_build_object('success',false,'error','Story media unavailable')); END IF;
   IF EXISTS(SELECT 1 FROM public.stories WHERE media_id=target) OR EXISTS(SELECT 1 FROM public.posts WHERE media_id=target)
      OR EXISTS(SELECT 1 FROM public.reels WHERE video_media_id=target OR thumbnail_media_id=target)
      OR EXISTS(SELECT 1 FROM public.normal_profiles WHERE avatar_media_id=target)
   THEN RETURN jsonb_build_object('status',409,'body',jsonb_build_object('success',false,'error','Media already attached')); END IF;
   IF (SELECT count(*) FROM public.stories WHERE account_id=actor AND deleted_at IS NULL AND expires_at>clock_timestamp())>=10
   THEN RETURN jsonb_build_object('status',429,'body',jsonb_build_object('success',false,'error','Maximum 10 active Stories')); END IF;
   INSERT INTO public.stories(account_id,media_id,caption) VALUES(actor,target,value) RETURNING * INTO s;
   affected:=s.id;
   result:=jsonb_build_object('status',201,'body',jsonb_build_object('success',true,'story',jsonb_build_object('id',s.id,'accountId',actor,'caption',s.caption,'createdAt',s.created_at,'expiresAt',s.expires_at,'durationMs',s.duration_ms,'media',jsonb_build_object('id',m.id,'type',m.media_type,'mimeType',m.mime_type,'url','/api/stories/'||s.id||'/media','requiresAuth',true,'transport','bearer-fetch'))));
 ELSIF op='story_delete' THEN
   UPDATE public.stories SET deleted_at=clock_timestamp() WHERE id=target AND account_id=actor AND deleted_at IS NULL RETURNING id INTO affected;
 ELSIF op='highlight_create' THEN
   IF value IS NULL OR length(btrim(value)) NOT BETWEEN 1 AND 60 OR value~'[[:cntrl:]]' THEN RAISE EXCEPTION 'Invalid Highlight title' USING ERRCODE='22023'; END IF;
   IF (SELECT count(*) FROM public.story_highlights WHERE account_id=actor AND deleted_at IS NULL)>=20
   THEN RETURN jsonb_build_object('status',429,'body',jsonb_build_object('success',false,'error','Maximum 20 Highlights')); END IF;
   INSERT INTO public.story_highlights(account_id,title) VALUES(actor,btrim(value)) RETURNING * INTO h;
   affected:=h.id; result:=jsonb_build_object('status',201,'body',jsonb_build_object('success',true,'highlight',jsonb_build_object('id',h.id,'accountId',actor,'title',h.title,'createdAt',h.created_at,'updatedAt',h.updated_at)));
  ELSIF op='highlight_rename' THEN
    IF value IS NULL OR length(btrim(value)) NOT BETWEEN 1 AND 60 OR value~'[[:cntrl:]]'
    THEN RAISE EXCEPTION 'Invalid Highlight title' USING ERRCODE='22023'; END IF;
    UPDATE public.story_highlights SET title=btrim(value),updated_at=clock_timestamp() WHERE id=target AND account_id=actor AND deleted_at IS NULL RETURNING id,account_id,title,created_at,updated_at,deleted_at INTO h;
   IF FOUND THEN affected:=h.id; result:=jsonb_build_object('status',200,'body',jsonb_build_object('success',true,'highlight',jsonb_build_object('id',h.id,'accountId',actor,'title',h.title,'createdAt',h.created_at,'updatedAt',h.updated_at))); END IF;
 ELSIF op='highlight_delete' THEN
   SELECT id INTO h FROM public.story_highlights WHERE id=target AND account_id=actor AND deleted_at IS NULL FOR UPDATE;
   IF FOUND THEN DELETE FROM public.story_highlight_items WHERE highlight_id=target; UPDATE public.story_highlights SET deleted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=target; affected:=target; END IF;
 ELSE
   SELECT id INTO h FROM public.story_highlights WHERE id=target AND account_id=actor AND deleted_at IS NULL FOR UPDATE;
   IF FOUND THEN
     IF op='highlight_remove' THEN DELETE FROM public.story_highlight_items WHERE highlight_id=target AND story_id=secondary; GET DIAGNOSTICS inserted=ROW_COUNT; IF inserted=1 THEN UPDATE public.story_highlights SET updated_at=clock_timestamp() WHERE id=target; affected:=target; END IF;
     ELSE
       SELECT id,account_id,media_id,caption,created_at,expires_at,deleted_at,duration_ms INTO s FROM public.stories WHERE id=secondary AND account_id=actor AND deleted_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE;
       IF FOUND AND public.basubasa_story_media_eligible_v1(s.media_id,actor) THEN
         IF EXISTS(SELECT 1 FROM public.story_highlight_items WHERE highlight_id=target AND story_id=secondary) THEN RETURN jsonb_build_object('status',409,'body',jsonb_build_object('success',false,'error','Story already in Highlight')); END IF;
         SELECT x INTO slot FROM generate_series(0,99) x WHERE NOT EXISTS(SELECT 1 FROM public.story_highlight_items WHERE highlight_id=target AND position=x) ORDER BY x LIMIT 1;
         IF slot IS NULL THEN RETURN jsonb_build_object('status',429,'body',jsonb_build_object('success',false,'error','Maximum 100 items')); END IF;
         INSERT INTO public.story_highlight_items(highlight_id,story_id,position) VALUES(target,secondary,slot); UPDATE public.story_highlights SET updated_at=clock_timestamp() WHERE id=target; affected:=target; result:=jsonb_build_object('status',201,'body',jsonb_build_object('success',true,'storyId',secondary,'position',slot));
       END IF;
     END IF;
   END IF;
 END IF;
 IF affected IS NULL THEN RETURN jsonb_build_object('status',404,'body',jsonb_build_object('success',false,'error','Story or Highlight unavailable')); END IF;
 IF exp<=floor(extract(epoch FROM clock_timestamp()))::bigint OR NOT EXISTS(SELECT 1 FROM public.sessions WHERE id=sid AND account_id=actor AND revoked_at IS NULL AND expires_at>clock_timestamp())
 THEN RAISE EXCEPTION 'Mutation authorization expired' USING ERRCODE='42501'; END IF;
 INSERT INTO basubasa_story_lifecycle_private.audit(request_id,actor_id,operation,target_id,secondary_id,payload_sha256) VALUES(req_id,actor,op,affected,secondary,hash);
 RETURN coalesce(result,jsonb_build_object('status',200,'body',jsonb_build_object('success',true,'deleted',true)));
END;
$fn$;
ALTER FUNCTION public.basubasa_story_media_eligible_v1(uuid,uuid) OWNER TO basubasa_story_lifecycle_owner;
ALTER FUNCTION public.basubasa_story_lifecycle_v1(text,text,text) OWNER TO basubasa_story_lifecycle_owner;
REVOKE ALL ON FUNCTION public.basubasa_story_media_eligible_v1(uuid,uuid),public.basubasa_story_lifecycle_v1(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_story_lifecycle_v1(text,text,text) TO socialapp;
COMMIT;
