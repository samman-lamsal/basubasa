-- Comment V2 HTTP/SQL completion candidate for the disposable PG18 lab.
-- It is intentionally separate from the identity expansion and never opens
-- the JavaScript readiness constants.  Provision proof keys only inside the
-- disposable lab; this file contains no secret material.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  IF current_database() <> 'basubasa_completion_lab'
     OR inet_server_addr() IS NOT NULL
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
  THEN RAISE EXCEPTION 'Disposable private PostgreSQL 18 lab required'; END IF;
  IF to_regrole('basubasa_comment_owner') IS NULL OR to_regrole('basubasa_read_owner') IS NULL
     OR to_regrole('socialapp') IS NULL
  THEN RAISE EXCEPTION 'Comment/read least-privilege roles are required'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relname='accounts' AND c.relrowsecurity
  ) THEN RAISE EXCEPTION 'Account RLS lock boundary is required'; END IF;
END;
$guard$;

CREATE SCHEMA IF NOT EXISTS basubasa_comment_private;
ALTER SCHEMA basubasa_comment_private OWNER TO basubasa_comment_owner;
REVOKE ALL ON SCHEMA basubasa_comment_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS basubasa_comment_private.proof_key(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  secret bytea NOT NULL CHECK(octet_length(secret)=32)
);
CREATE TABLE IF NOT EXISTS basubasa_comment_private.readiness(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  v2_enabled boolean NOT NULL DEFAULT false
);
INSERT INTO basubasa_comment_private.readiness(singleton,v2_enabled)
VALUES(true,false) ON CONFLICT(singleton) DO NOTHING;
ALTER TABLE basubasa_comment_private.proof_key OWNER TO basubasa_comment_owner;
ALTER TABLE basubasa_comment_private.readiness OWNER TO basubasa_comment_owner;
REVOKE ALL ON ALL TABLES IN SCHEMA basubasa_comment_private FROM PUBLIC,socialapp;
GRANT USAGE ON SCHEMA basubasa_comment_private TO basubasa_comment_owner;
GRANT UPDATE(v2_enabled) ON basubasa_comment_private.readiness TO basubasa_comment_owner;

GRANT USAGE ON SCHEMA public TO basubasa_comment_owner;
GRANT SELECT(id,account_type,status,auth_version,email_verified_at,deactivated_at,deletion_requested_at,suspended_until)
  ON public.accounts TO basubasa_comment_owner;
GRANT UPDATE(updated_at) ON public.accounts TO basubasa_comment_owner;
GRANT SELECT(id,account_id,revoked_at,expires_at) ON public.sessions TO basubasa_comment_owner;
GRANT UPDATE(revoked_at) ON public.sessions TO basubasa_comment_owner;
GRANT SELECT(id,account_id,anonymous_alias_id,posting_mode,deleted_at,expires_at) ON public.posts TO basubasa_comment_owner;
GRANT UPDATE(deleted_at) ON public.posts TO basubasa_comment_owner;
GRANT SELECT(id,post_id,account_id,anonymous_alias_id,parent_comment_id,content,author_mode,deleted_at,created_at)
  ON public.comments TO basubasa_comment_owner;
GRANT UPDATE(deleted_at,content) ON public.comments TO basubasa_comment_owner;
GRANT INSERT(post_id,account_id,anonymous_alias_id,parent_comment_id,content,author_mode) ON public.comments TO basubasa_comment_owner;
GRANT SELECT(id,account_id,context_id,public_alias) ON public.anonymous_aliases TO basubasa_comment_owner;
GRANT INSERT(account_id,context_id,public_alias) ON public.anonymous_aliases TO basubasa_comment_owner;
GRANT UPDATE(created_at) ON public.anonymous_aliases TO basubasa_comment_owner;
GRANT SELECT(account_id,username,display_name,is_private) ON public.normal_profiles TO basubasa_comment_owner;
GRANT SELECT(follower_account_id,followed_account_id) ON public.follows TO basubasa_comment_owner;
GRANT SELECT(blocker_account_id,blocked_account_id) ON public.blocks TO basubasa_comment_owner;
GRANT INSERT(recipient_account_id,actor_account_id,actor_anonymous_alias_id,type,post_id,comment_id,actor_mode)
  ON public.notifications TO basubasa_comment_owner;

CREATE TABLE IF NOT EXISTS basubasa_comment_private.create_requests(
  actor_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  comment_id uuid NOT NULL,
  PRIMARY KEY(actor_id,request_id)
);
ALTER TABLE basubasa_comment_private.create_requests OWNER TO basubasa_comment_owner;
REVOKE ALL ON basubasa_comment_private.create_requests FROM PUBLIC,socialapp;

CREATE OR REPLACE FUNCTION public.basubasa_comment_visibility_v2(p_post uuid,p_actor uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public AS $fn$
DECLARE owner_id uuid; owner_type text; owner_status text; owner_suspended_until timestamptz;
  owner_deactivated_at timestamptz; owner_deletion_requested_at timestamptz;
  private_account boolean; post_mode text; post_alias uuid; post_deleted_at timestamptz;
  post_expires_at timestamptz; decision text;
BEGIN
  SELECT p.account_id,a.account_type,a.status,a.suspended_until,a.deactivated_at,
      a.deletion_requested_at,coalesce(np.is_private,false),p.posting_mode,
      p.anonymous_alias_id,p.deleted_at,p.expires_at
    INTO owner_id,owner_type,owner_status,owner_suspended_until,owner_deactivated_at,
      owner_deletion_requested_at,private_account,post_mode,post_alias,post_deleted_at,post_expires_at
    FROM public.posts p
    JOIN public.accounts a ON a.id=p.account_id
    LEFT JOIN public.normal_profiles np ON np.account_id=p.account_id
   WHERE p.id=p_post;
  IF NOT FOUND THEN RETURN 'hidden'; END IF;
  IF post_deleted_at IS NOT NULL OR (post_expires_at IS NOT NULL AND post_expires_at<=clock_timestamp())
     OR owner_status IS DISTINCT FROM 'active' OR owner_deactivated_at IS NOT NULL
     OR owner_deletion_requested_at IS NOT NULL
     OR (owner_suspended_until IS NOT NULL AND owner_suspended_until>clock_timestamp())
  THEN RETURN 'hidden'; END IF;
  IF post_mode='normal' THEN
    IF owner_type IS DISTINCT FROM 'normal' OR post_alias IS NOT NULL
       OR NOT EXISTS(SELECT 1 FROM public.normal_profiles np WHERE np.account_id=owner_id)
    THEN RETURN 'hidden'; END IF;
  ELSIF post_mode='anonymous' THEN
    IF owner_type IS DISTINCT FROM 'anonymous' OR NOT EXISTS(
      SELECT 1 FROM public.anonymous_aliases aa
       WHERE aa.id=post_alias AND aa.account_id=owner_id AND aa.context_id=p_post
         AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RETURN 'hidden'; END IF;
  ELSE
    RETURN 'hidden';
  END IF;
  IF p_actor IS NOT NULL AND EXISTS(SELECT 1 FROM public.blocks b WHERE
      (b.blocker_account_id=p_actor AND b.blocked_account_id=owner_id) OR
      (b.blocked_account_id=p_actor AND b.blocker_account_id=owner_id)) THEN RETURN 'blocked'; END IF;
  IF private_account AND p_actor IS DISTINCT FROM owner_id AND NOT EXISTS(
      SELECT 1 FROM public.follows f WHERE f.follower_account_id=p_actor AND f.followed_account_id=owner_id)
  THEN RETURN 'hidden'; END IF;
  RETURN 'allow';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_comment_create_v1(
 p_actor uuid,p_session uuid,p_version integer,p_request uuid,p_post uuid,p_parent uuid,
 p_content text,p_exp bigint,p_signature text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public AS $fn$
DECLARE k bytea; body text; a record; p record; par record; owner_id uuid; parent_owner uuid;
 alias_id uuid; alias_text text; c record; recipient uuid; attempt integer;
BEGIN
  SELECT secret INTO k FROM basubasa_comment_private.proof_key WHERE singleton=true;
  IF k IS NULL OR p_actor IS NULL OR p_session IS NULL OR p_request IS NULL OR p_post IS NULL
     OR p_version IS NULL OR p_version<0 OR p_content IS NULL OR p_content<>btrim(p_content)
     OR length(p_content) NOT BETWEEN 1 AND 3000 OR p_exp IS NULL
     OR p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint
     OR p_exp>floor(extract(epoch FROM clock_timestamp()))::bigint+30
     OR p_signature IS NULL OR length(p_signature)<>64 OR p_signature !~ '^[0-9a-f]{64}$'
  THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  body:=concat_ws(E'\n','basubasa-comment-create-v1',lower(p_actor::text),lower(p_session::text),p_version,
    lower(p_request::text),lower(p_post::text),coalesce(lower(p_parent::text),'-'),
    encode(public.digest(convert_to(p_content,'UTF8'),'sha256'),'hex'),p_exp);
  IF encode(public.hmac(convert_to(body,'UTF8'),k,'sha256'),'hex')<>lower(p_signature)
  THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  SELECT account_id INTO owner_id FROM public.posts WHERE id=p_post;
  IF owner_id IS NULL THEN RETURN jsonb_build_object('outcome','hidden'); END IF;
  IF p_parent IS NOT NULL THEN SELECT account_id INTO parent_owner FROM public.comments WHERE id=p_parent AND post_id=p_post; END IF;
  FOR a IN SELECT DISTINCT x FROM unnest(ARRAY[p_actor,owner_id,parent_owner]::uuid[]) x WHERE x IS NOT NULL ORDER BY x LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('basubasa:comment-account:v2:'||a.x::text,715019));
  END LOOP;
  PERFORM id FROM public.accounts WHERE id=ANY(ARRAY[p_actor,owner_id,parent_owner]) ORDER BY id FOR UPDATE;
  SELECT account_type,status,auth_version,email_verified_at,deactivated_at,deletion_requested_at,suspended_until INTO a
    FROM public.accounts WHERE id=p_actor;
  IF NOT FOUND OR a.account_type<>'anonymous' OR a.status<>'active' OR a.auth_version IS DISTINCT FROM p_version
     OR a.email_verified_at IS NULL OR a.deactivated_at IS NOT NULL OR a.deletion_requested_at IS NOT NULL
     OR (a.suspended_until IS NOT NULL AND a.suspended_until>clock_timestamp()) THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  IF NOT EXISTS(SELECT 1 FROM public.sessions WHERE id=p_session AND account_id=p_actor AND revoked_at IS NULL AND expires_at>clock_timestamp())
  THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  SELECT id,account_id,anonymous_alias_id,deleted_at,expires_at INTO p FROM public.posts WHERE id=p_post FOR SHARE;
  IF NOT FOUND OR p.account_id IS DISTINCT FROM owner_id OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at<=clock_timestamp())
     OR public.basubasa_comment_visibility_v2(p_post,p_actor)<>'allow' THEN RETURN jsonb_build_object('outcome','hidden'); END IF;
  IF p_parent IS NOT NULL THEN
    SELECT account_id,anonymous_alias_id,author_mode,deleted_at INTO par FROM public.comments WHERE id=p_parent AND post_id=p_post FOR SHARE;
    IF NOT FOUND OR par.deleted_at IS NOT NULL OR par.account_id IS DISTINCT FROM parent_owner OR par.author_mode IS NULL OR par.author_mode<>'anonymous'
       OR NOT EXISTS(SELECT 1 FROM public.anonymous_aliases aa WHERE aa.id=par.anonymous_alias_id AND aa.account_id=parent_owner AND aa.context_id=p_post
       AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RETURN jsonb_build_object('outcome','parent'); END IF;
    IF NOT EXISTS(SELECT 1 FROM public.accounts parent_actor
        WHERE parent_actor.id=parent_owner AND parent_actor.status='active'
          AND parent_actor.deactivated_at IS NULL AND parent_actor.deletion_requested_at IS NULL
          AND (parent_actor.suspended_until IS NULL OR parent_actor.suspended_until<=clock_timestamp()))
    THEN RETURN jsonb_build_object('outcome','parent'); END IF;
    IF EXISTS(SELECT 1 FROM public.blocks b WHERE (b.blocker_account_id=p_actor AND b.blocked_account_id=parent_owner) OR
      (b.blocked_account_id=p_actor AND b.blocker_account_id=parent_owner)) THEN RETURN jsonb_build_object('outcome','blocked'); END IF;
    recipient:=parent_owner;
  ELSE recipient:=owner_id; END IF;
  INSERT INTO basubasa_comment_private.create_requests(actor_id,request_id,comment_id)
    VALUES(p_actor,p_request,gen_random_uuid()) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome','duplicate'); END IF;
  SELECT id,public_alias INTO alias_id,alias_text FROM public.anonymous_aliases WHERE account_id=p_actor AND context_id=p_post;
  IF alias_id IS NULL THEN
    FOR attempt IN 1..5 LOOP
      alias_text:='anon_'||encode(public.gen_random_bytes(4),'hex');
      INSERT INTO public.anonymous_aliases(account_id,context_id,public_alias) VALUES(p_actor,p_post,alias_text)
        ON CONFLICT DO NOTHING RETURNING id INTO alias_id;
      EXIT WHEN alias_id IS NOT NULL;
    END LOOP;
  END IF;
  IF alias_id IS NULL OR alias_text IS NULL OR length(alias_text)<>13 OR alias_text !~ '^anon_[0-9a-f]{8}$'
  THEN RAISE EXCEPTION 'Anonymous identity unavailable' USING ERRCODE='23514'; END IF;
  INSERT INTO public.comments(post_id,account_id,anonymous_alias_id,parent_comment_id,content,author_mode)
    VALUES(p_post,p_actor,alias_id,p_parent,p_content,'anonymous') RETURNING id,created_at INTO c;
  IF recipient<>p_actor THEN
    INSERT INTO public.notifications(recipient_account_id,actor_account_id,actor_anonymous_alias_id,type,post_id,comment_id,actor_mode)
      VALUES(recipient,p_actor,alias_id,CASE WHEN p_parent IS NULL THEN 'comment' ELSE 'reply' END,p_post,c.id,'anonymous');
  END IF;
  IF p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint OR NOT EXISTS(
    SELECT 1 FROM public.sessions WHERE id=p_session AND account_id=p_actor AND revoked_at IS NULL AND expires_at>clock_timestamp())
  THEN RAISE EXCEPTION 'Creation authorization expired' USING ERRCODE='42501'; END IF;
  RETURN jsonb_build_object('outcome','created','id',c.id,'postId',p_post,'parentCommentId',p_parent,
    'content',p_content,'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'alias',alias_text);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_comment_create_v2(
 p_actor uuid,p_session uuid,p_version integer,p_request uuid,p_post uuid,p_parent uuid,p_content text,p_mode text,p_exp bigint,p_signature text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public AS $fn$
DECLARE k bytea; body text; a record; p record; par record; owner_id uuid; parent_owner uuid;
 alias_id uuid; alias_text text; c record; recipient uuid; attempt integer; profile_user text; profile_display text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM basubasa_comment_private.readiness WHERE singleton=true AND v2_enabled) THEN RETURN jsonb_build_object('outcome','not_ready'); END IF;
  SELECT secret INTO k FROM basubasa_comment_private.proof_key WHERE singleton=true;
  IF k IS NULL OR p_actor IS NULL OR p_session IS NULL OR p_request IS NULL OR p_post IS NULL OR p_version IS NULL OR p_version<0
     OR p_mode NOT IN ('normal','anonymous') OR p_content IS NULL OR p_content<>btrim(p_content) OR length(p_content) NOT BETWEEN 1 AND 3000
     OR p_exp IS NULL OR p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint
     OR p_exp>floor(extract(epoch FROM clock_timestamp()))::bigint+30 OR p_signature IS NULL
     OR length(p_signature)<>64 OR p_signature !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  body:=concat_ws(E'\n','basubasa-comment-create-v2',lower(p_actor::text),lower(p_session::text),p_version,lower(p_request::text),
    lower(p_post::text),coalesce(lower(p_parent::text),'-'),encode(public.digest(convert_to(p_content,'UTF8'),'sha256'),'hex'),p_mode,p_exp);
  IF encode(public.hmac(convert_to(body,'UTF8'),k,'sha256'),'hex')<>lower(p_signature) THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  SELECT account_id INTO owner_id FROM public.posts WHERE id=p_post;
  IF owner_id IS NULL THEN RETURN jsonb_build_object('outcome','hidden'); END IF;
  IF p_parent IS NOT NULL THEN SELECT account_id INTO parent_owner FROM public.comments WHERE id=p_parent AND post_id=p_post; END IF;
  FOR a IN SELECT DISTINCT x FROM unnest(ARRAY[p_actor,owner_id,parent_owner]::uuid[]) x WHERE x IS NOT NULL ORDER BY x LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('basubasa:comment-account:v2:'||a.x::text,715019));
  END LOOP;
  PERFORM id FROM public.accounts WHERE id=ANY(ARRAY[p_actor,owner_id,parent_owner]) ORDER BY id FOR UPDATE;
  SELECT account_type,status,auth_version,email_verified_at,deactivated_at,deletion_requested_at,suspended_until INTO a FROM public.accounts WHERE id=p_actor;
  IF NOT FOUND OR a.status<>'active' OR a.auth_version IS DISTINCT FROM p_version OR a.email_verified_at IS NULL
     OR a.deactivated_at IS NOT NULL OR a.deletion_requested_at IS NOT NULL OR (a.suspended_until IS NOT NULL AND a.suspended_until>clock_timestamp())
  THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  IF p_mode='normal' AND a.account_type<>'normal' THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  IF NOT EXISTS(SELECT 1 FROM public.sessions WHERE id=p_session AND account_id=p_actor AND revoked_at IS NULL AND expires_at>clock_timestamp())
  THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  SELECT id,account_id,deleted_at,expires_at INTO p FROM public.posts WHERE id=p_post FOR SHARE;
  IF NOT FOUND OR p.account_id IS DISTINCT FROM owner_id OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at<=clock_timestamp())
     OR public.basubasa_comment_visibility_v2(p_post,p_actor)<>'allow' THEN RETURN jsonb_build_object('outcome','hidden'); END IF;
  IF p_parent IS NOT NULL THEN
    SELECT account_id,anonymous_alias_id,author_mode,deleted_at INTO par FROM public.comments WHERE id=p_parent AND post_id=p_post FOR SHARE;
    IF NOT FOUND OR par.deleted_at IS NOT NULL OR par.account_id IS DISTINCT FROM parent_owner OR par.author_mode IS NULL OR par.author_mode NOT IN ('normal','anonymous') THEN RETURN jsonb_build_object('outcome','parent'); END IF;
    IF par.author_mode='anonymous' AND NOT EXISTS(SELECT 1 FROM public.anonymous_aliases aa WHERE aa.id=par.anonymous_alias_id AND aa.account_id=parent_owner AND aa.context_id=p_post
       AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RETURN jsonb_build_object('outcome','parent'); END IF;
    IF par.author_mode='normal' AND (par.anonymous_alias_id IS NOT NULL OR NOT EXISTS(SELECT 1 FROM public.accounts parent_actor
         JOIN public.normal_profiles np ON np.account_id=parent_actor.id
         WHERE parent_actor.id=parent_owner AND parent_actor.account_type='normal'))
    THEN RETURN jsonb_build_object('outcome','parent'); END IF;
    IF NOT EXISTS(SELECT 1 FROM public.accounts parent_actor
        WHERE parent_actor.id=parent_owner AND parent_actor.status='active'
          AND parent_actor.deactivated_at IS NULL AND parent_actor.deletion_requested_at IS NULL
          AND (parent_actor.suspended_until IS NULL OR parent_actor.suspended_until<=clock_timestamp()))
    THEN RETURN jsonb_build_object('outcome','parent'); END IF;
    IF EXISTS(SELECT 1 FROM public.blocks b WHERE (b.blocker_account_id=p_actor AND b.blocked_account_id=parent_owner) OR (b.blocked_account_id=p_actor AND b.blocker_account_id=parent_owner))
    THEN RETURN jsonb_build_object('outcome','blocked'); END IF;
    recipient:=parent_owner;
  ELSE recipient:=owner_id; END IF;
  INSERT INTO basubasa_comment_private.create_requests(actor_id,request_id,comment_id)
    VALUES(p_actor,p_request,gen_random_uuid()) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome','duplicate'); END IF;
  IF p_mode='anonymous' THEN
    SELECT id,public_alias INTO alias_id,alias_text FROM public.anonymous_aliases WHERE account_id=p_actor AND context_id=p_post;
    IF alias_id IS NULL THEN
      FOR attempt IN 1..5 LOOP
        alias_text:='anon_'||encode(public.gen_random_bytes(4),'hex');
        INSERT INTO public.anonymous_aliases(account_id,context_id,public_alias) VALUES(p_actor,p_post,alias_text)
          ON CONFLICT DO NOTHING RETURNING id INTO alias_id;
        EXIT WHEN alias_id IS NOT NULL;
      END LOOP;
    END IF;
    IF alias_id IS NULL THEN RAISE EXCEPTION 'Anonymous identity unavailable' USING ERRCODE='23514'; END IF;
  ELSE
    SELECT username,coalesce(display_name,'') INTO profile_user,profile_display FROM public.normal_profiles WHERE account_id=p_actor;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome','denied'); END IF;
  END IF;
  INSERT INTO public.comments(post_id,account_id,anonymous_alias_id,parent_comment_id,content,author_mode)
    VALUES(p_post,p_actor,alias_id,p_parent,p_content,p_mode) RETURNING id,created_at INTO c;
  IF recipient<>p_actor THEN
    INSERT INTO public.notifications(recipient_account_id,actor_account_id,actor_anonymous_alias_id,type,post_id,comment_id,actor_mode)
      VALUES(recipient,p_actor,alias_id,CASE WHEN p_parent IS NULL THEN 'comment' ELSE 'reply' END,p_post,c.id,p_mode);
  END IF;
  IF p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint OR NOT EXISTS(SELECT 1 FROM public.sessions WHERE id=p_session AND account_id=p_actor AND revoked_at IS NULL AND expires_at>clock_timestamp())
  THEN RAISE EXCEPTION 'Creation authorization expired' USING ERRCODE='42501'; END IF;
  RETURN jsonb_build_object('outcome','created','id',c.id,'postId',p_post,'parentCommentId',p_parent,'content',p_content,
    'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'identity',jsonb_build_object('mode',p_mode,'accountType',a.account_type,'accountId',p_actor,'contextId',p_post,
      'aliasId',alias_id,'alias',alias_text,'aliasAccountId',CASE WHEN p_mode='anonymous' THEN p_actor ELSE NULL END,
      'aliasContextId',CASE WHEN p_mode='anonymous' THEN p_post ELSE NULL END,
      'profileAccountId',CASE WHEN p_mode='normal' THEN p_actor ELSE NULL END,'username',profile_user,'displayName',profile_display));
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_comment_edit_v2(
 p_comment uuid,p_actor uuid,p_session uuid,p_version integer,p_content text,p_exp bigint,p_signature text)
RETURNS TABLE(id uuid,post_id uuid,parent_comment_id uuid,content text,created_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE k bytea; body text; owner uuid; pid uuid;
BEGIN
 SELECT secret INTO k FROM basubasa_comment_private.proof_key WHERE singleton=true;
 body:=concat_ws(E'\n','basubasa-comment-mutation-v2','edit',lower(p_actor::text),lower(p_session::text),p_version,lower(p_comment::text),encode(public.digest(convert_to(coalesce(p_content,''),'UTF8'),'sha256'),'hex'),p_exp);
 IF k IS NULL OR p_comment IS NULL OR p_actor IS NULL OR p_session IS NULL OR p_version IS NULL OR p_version<0 OR p_content IS NULL OR p_content<>btrim(p_content) OR length(p_content) NOT BETWEEN 1 AND 3000 OR p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint OR p_exp>floor(extract(epoch FROM clock_timestamp()))::bigint+30 OR p_signature IS NULL OR encode(public.hmac(convert_to(body,'UTF8'),k,'sha256'),'hex')<>lower(p_signature) THEN RETURN; END IF;
 SELECT c.account_id,c.post_id INTO owner,pid FROM public.comments c WHERE c.id=p_comment;
 IF owner IS NULL OR owner IS DISTINCT FROM p_actor THEN RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('basubasa:comment-account:v2:'||p_actor::text,715019));
  IF NOT EXISTS(SELECT 1 FROM public.accounts a WHERE a.id=p_actor AND a.status='active' AND a.auth_version=p_version AND a.email_verified_at IS NOT NULL AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL AND (a.suspended_until IS NULL OR a.suspended_until<=clock_timestamp())) THEN RETURN; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.sessions s WHERE s.id=p_session AND s.account_id=p_actor AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RETURN; END IF;
 RETURN QUERY UPDATE public.comments c SET content=p_content WHERE c.id=p_comment AND c.account_id=p_actor AND c.deleted_at IS NULL
   RETURNING c.id,c.post_id,c.parent_comment_id,c.content,c.created_at;
 IF p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint THEN RAISE EXCEPTION 'Mutation authorization expired' USING ERRCODE='42501'; END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_comment_delete_v2(
 p_comment uuid,p_actor uuid,p_session uuid,p_version integer,p_exp bigint,p_signature text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE k bytea; body text; owner uuid; affected integer;
BEGIN
 SELECT secret INTO k FROM basubasa_comment_private.proof_key WHERE singleton=true;
 body:=concat_ws(E'\n','basubasa-comment-mutation-v2','delete',lower(p_actor::text),lower(p_session::text),p_version,lower(p_comment::text),encode(public.digest(convert_to('','UTF8'),'sha256'),'hex'),p_exp);
 IF k IS NULL OR p_comment IS NULL OR p_actor IS NULL OR p_session IS NULL OR p_version IS NULL OR p_version<0 OR p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint OR p_exp>floor(extract(epoch FROM clock_timestamp()))::bigint+30 OR p_signature IS NULL OR encode(public.hmac(convert_to(body,'UTF8'),k,'sha256'),'hex')<>lower(p_signature) THEN RETURN false; END IF;
 SELECT account_id INTO owner FROM public.comments WHERE id=p_comment;
 IF owner IS DISTINCT FROM p_actor THEN RETURN false; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('basubasa:comment-account:v2:'||p_actor::text,715019));
 IF NOT EXISTS(SELECT 1 FROM public.accounts WHERE id=p_actor AND status='active' AND auth_version=p_version AND email_verified_at IS NOT NULL AND deactivated_at IS NULL AND deletion_requested_at IS NULL AND (suspended_until IS NULL OR suspended_until<=clock_timestamp())) THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.sessions WHERE id=p_session AND account_id=p_actor AND revoked_at IS NULL AND expires_at>clock_timestamp()) THEN RETURN false; END IF;
 UPDATE public.comments SET deleted_at=clock_timestamp() WHERE id=p_comment AND account_id=p_actor AND deleted_at IS NULL;
 GET DIAGNOSTICS affected = ROW_COUNT;
 IF p_exp<=floor(extract(epoch FROM clock_timestamp()))::bigint THEN RAISE EXCEPTION 'Mutation authorization expired' USING ERRCODE='42501'; END IF;
 RETURN affected=1;
END;
$fn$;

-- The web role receives only EXECUTE; all comment table reads/writes stay in
-- the NOLOGIN SECURITY DEFINER owner boundary.
ALTER FUNCTION public.basubasa_comment_visibility_v2(uuid,uuid) OWNER TO basubasa_comment_owner;
ALTER FUNCTION public.basubasa_comment_create_v1(uuid,uuid,integer,uuid,uuid,uuid,text,bigint,text) OWNER TO basubasa_comment_owner;
ALTER FUNCTION public.basubasa_comment_create_v2(uuid,uuid,integer,uuid,uuid,uuid,text,text,bigint,text) OWNER TO basubasa_comment_owner;
ALTER FUNCTION public.basubasa_comment_edit_v2(uuid,uuid,uuid,integer,text,bigint,text) OWNER TO basubasa_comment_owner;
ALTER FUNCTION public.basubasa_comment_delete_v2(uuid,uuid,uuid,integer,bigint,text) OWNER TO basubasa_comment_owner;
REVOKE ALL ON FUNCTION public.basubasa_comment_visibility_v2(uuid,uuid),public.basubasa_comment_create_v1(uuid,uuid,integer,uuid,uuid,uuid,text,bigint,text),
 public.basubasa_comment_create_v2(uuid,uuid,integer,uuid,uuid,uuid,text,text,bigint,text),public.basubasa_comment_edit_v2(uuid,uuid,uuid,integer,text,bigint,text),
 public.basubasa_comment_delete_v2(uuid,uuid,uuid,integer,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_comment_create_v1(uuid,uuid,integer,uuid,uuid,uuid,text,bigint,text),
 public.basubasa_comment_create_v2(uuid,uuid,integer,uuid,uuid,uuid,text,text,bigint,text),public.basubasa_comment_edit_v2(uuid,uuid,uuid,integer,text,bigint,text),
 public.basubasa_comment_delete_v2(uuid,uuid,uuid,integer,bigint,text) TO socialapp;

COMMIT;
