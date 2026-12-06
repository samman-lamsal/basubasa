-- Account/session-bound Comment reader for the identity-ready cutover.
-- The active source gate keeps the legacy reader selected until this function,
-- its grants and the identity migration are independently accepted.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
  IF current_database() <> 'basubasa_completion_lab'
     OR inet_server_addr() IS NOT NULL
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
  THEN RAISE EXCEPTION 'Disposable private PostgreSQL 18 lab required'; END IF;
  IF to_regrole('basubasa_read_owner') IS NULL OR to_regrole('socialapp') IS NULL
  THEN RAISE EXCEPTION 'Comment reader roles are required'; END IF;
END;
$guard$;

CREATE SCHEMA IF NOT EXISTS basubasa_read_private;
ALTER SCHEMA basubasa_read_private OWNER TO basubasa_read_owner;
REVOKE ALL ON SCHEMA basubasa_read_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS basubasa_read_private.proof_key(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  secret bytea NOT NULL CHECK(octet_length(secret)=32)
);
ALTER TABLE basubasa_read_private.proof_key OWNER TO basubasa_read_owner;
REVOKE ALL ON basubasa_read_private.proof_key FROM PUBLIC,socialapp;
GRANT USAGE ON SCHEMA public TO basubasa_read_owner;
GRANT SELECT(id,account_type,status,auth_version,email_verified_at,deactivated_at,deletion_requested_at,suspended_until)
  ON public.accounts TO basubasa_read_owner;
GRANT SELECT(id,account_id,revoked_at,expires_at) ON public.sessions TO basubasa_read_owner;
GRANT SELECT(id,account_id,anonymous_alias_id,parent_comment_id,post_id,content,author_mode,deleted_at,created_at)
  ON public.comments TO basubasa_read_owner;
GRANT SELECT(id,account_id,posting_mode,anonymous_alias_id,deleted_at,expires_at) ON public.posts TO basubasa_read_owner;
GRANT SELECT(id,account_id,context_id,public_alias) ON public.anonymous_aliases TO basubasa_read_owner;
GRANT SELECT(account_id,username,display_name,is_private) ON public.normal_profiles TO basubasa_read_owner;
GRANT SELECT(blocker_account_id,blocked_account_id) ON public.blocks TO basubasa_read_owner;
GRANT SELECT(follower_account_id,followed_account_id) ON public.follows TO basubasa_read_owner;
GRANT EXECUTE ON FUNCTION public.basubasa_comment_visibility_v2(uuid,uuid) TO basubasa_read_owner;

CREATE OR REPLACE FUNCTION public.basubasa_comments_capability_v2(p_body text,p_mac text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public AS $fn$
DECLARE d jsonb; k bytea; op text; aid uuid; sid uuid; pid uuid; cid uuid;
  av integer; lim integer; deadline bigint; ct timestamptz; purpose text; decision text; rows_json jsonb;
BEGIN
  SELECT secret INTO k FROM basubasa_read_private.proof_key WHERE singleton=true;
  IF k IS NULL OR p_body IS NULL OR octet_length(p_body)>2048 OR p_mac IS NULL OR length(p_mac)<>64
     OR p_mac !~ '^[0-9a-f]{64}$' OR encode(public.hmac(convert_to(p_body,'UTF8'),k,'sha256'),'hex')<>lower(p_mac)
  THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  BEGIN
    d:=p_body::jsonb;
    IF jsonb_typeof(d)<>'array' OR jsonb_array_length(d)<>11 OR d->>0 IS DISTINCT FROM 'basubasa-read-v2'
    THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
    op:=d->>1; aid:=(d->>2)::uuid; sid:=(d->>3)::uuid; av:=(d->>4)::integer; pid:=(d->>5)::uuid;
    purpose:=d->>6; ct:=(d->>7)::timestamptz; cid:=(d->>8)::uuid; lim:=(d->>9)::integer; deadline:=(d->>10)::bigint;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow
  THEN RETURN jsonb_build_object('outcome','invalid'); END;
  IF op<>'comments' OR purpose<>'read' OR pid IS NULL OR lim IS NULL OR lim<1 OR lim>51
     OR ((ct IS NULL)<>(cid IS NULL)) OR deadline IS NULL
     OR deadline<=floor(extract(epoch FROM clock_timestamp()))::bigint
     OR deadline>floor(extract(epoch FROM clock_timestamp()))::bigint+30
  THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  IF aid IS NULL THEN
    IF sid IS NOT NULL OR av IS NOT NULL THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  ELSE
    IF sid IS NULL OR av IS NULL OR av<0 OR NOT EXISTS(
      SELECT 1 FROM public.accounts a JOIN public.sessions s ON s.account_id=a.id
       WHERE a.id=aid AND s.id=sid AND a.auth_version=av AND a.status IN ('active','restricted')
         AND a.email_verified_at IS NOT NULL AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
         AND (a.suspended_until IS NULL OR a.suspended_until<=clock_timestamp())
         AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())
    THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  END IF;
  decision:=public.basubasa_comment_visibility_v2(pid,aid);
  IF decision<>'allow' THEN RETURN jsonb_build_object('outcome','ok','decision',decision,'rows','[]'::jsonb); END IF;
  SELECT coalesce(jsonb_agg(x.x ORDER BY x.created_at,x.id),'[]'::jsonb) INTO rows_json
  FROM (
    SELECT jsonb_build_object(
      'id',c.id,'identity_mode',c.author_mode::text,'post_id',c.post_id,
      'parent_comment_id',c.parent_comment_id,'content',c.content,'created_at',c.created_at,
      'cursor_created_at',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'anonymous_alias_id',CASE WHEN c.author_mode='anonymous' THEN c.anonymous_alias_id ELSE NULL END,
      'anonymous_context_exists',CASE WHEN c.author_mode='anonymous' THEN true ELSE false END,
      'account_type',a.account_type::text,
      'username',CASE WHEN c.author_mode='normal' THEN np.username ELSE NULL END,
      'display_name',CASE WHEN c.author_mode='normal' THEN coalesce(np.display_name,'') ELSE NULL END,
      'public_alias',CASE WHEN c.author_mode='anonymous' THEN aa.public_alias ELSE NULL END
    ) AS x,c.created_at,c.id
    FROM public.comments c
    JOIN public.accounts a ON a.id=c.account_id
      AND a.status='active' AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
      AND (a.suspended_until IS NULL OR a.suspended_until<=clock_timestamp())
    LEFT JOIN public.normal_profiles np ON np.account_id=c.account_id
    LEFT JOIN public.anonymous_aliases aa ON aa.id=c.anonymous_alias_id AND aa.account_id=c.account_id AND aa.context_id=c.post_id
      AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$'
    WHERE c.post_id=pid AND c.deleted_at IS NULL
      AND ((c.author_mode='normal' AND c.anonymous_alias_id IS NULL AND a.account_type='normal' AND np.account_id IS NOT NULL)
        OR (c.author_mode='anonymous' AND aa.id IS NOT NULL))
      AND (aid IS NULL OR NOT EXISTS(SELECT 1 FROM public.blocks b WHERE
        (b.blocker_account_id=aid AND b.blocked_account_id=c.account_id) OR
        (b.blocked_account_id=aid AND b.blocker_account_id=c.account_id)))
      AND (ct IS NULL OR (c.created_at,c.id)>(ct,cid))
    ORDER BY c.created_at,c.id LIMIT lim
  ) x;
  IF deadline<=floor(extract(epoch FROM clock_timestamp()))::bigint OR (aid IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM public.accounts a JOIN public.sessions s ON s.account_id=a.id
     WHERE a.id=aid AND s.id=sid AND a.auth_version=av AND a.status IN ('active','restricted')
       AND a.email_verified_at IS NOT NULL AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
       AND (a.suspended_until IS NULL OR a.suspended_until<=clock_timestamp())
       AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()))
  THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  RETURN jsonb_build_object('outcome','ok','decision','allow','rows',rows_json);
END;
$fn$;
ALTER FUNCTION public.basubasa_comments_capability_v2(text,text) OWNER TO basubasa_read_owner;
REVOKE ALL ON FUNCTION public.basubasa_comments_capability_v2(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_comments_capability_v2(text,text) TO socialapp;
COMMIT;
