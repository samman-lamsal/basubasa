-- REVIEW ONLY: aggregate output, no samples, no row identifiers, no backfill.
-- Never run from Codex without separate approval. No new identity columns used.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
DO $review$
BEGIN
    IF current_database() <> 'socialapp_test' OR inet_server_addr() IS NOT NULL THEN
        RAISE EXCEPTION 'Isolated local socialapp_test required';
    END IF;
END;
$review$;

SELECT a.account_type,
       count(*) AS total_posts,
       count(*) FILTER (WHERE p.anonymous_alias_id IS NULL) AS missing_reference_not_normal_evidence,
       count(*) FILTER (WHERE p.anonymous_alias_id IS NOT NULL AND aa.id IS NULL) AS orphan_reference,
       count(*) FILTER (WHERE aa.id IS NOT NULL AND
           (aa.account_id <> p.account_id OR aa.context_id <> p.id)) AS owner_or_context_mismatch,
       count(*) FILTER (WHERE aa.id IS NOT NULL AND
           (length(aa.public_alias) <> 13 OR aa.public_alias !~ '^anon_[0-9a-f]{8}$')) AS unsupported_format,
       count(*) FILTER (WHERE aa.account_id = p.account_id AND aa.context_id = p.id
           AND length(aa.public_alias) = 13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$') AS valid_alias_evidence,
       count(*) FILTER (WHERE p.anonymous_alias_id IS NULL AND EXISTS (
           SELECT 1 FROM public.anonymous_aliases h
           WHERE h.account_id = p.account_id AND h.context_id = p.id)) AS cleared_reference_with_history
FROM public.posts p
LEFT JOIN public.accounts a ON a.id = p.account_id
LEFT JOIN public.anonymous_aliases aa ON aa.id = p.anonymous_alias_id
GROUP BY a.account_type;

SELECT count(*) AS total_comments,
       count(*) FILTER (WHERE c.anonymous_alias_id IS NULL) AS missing_reference_not_normal_evidence,
       count(*) FILTER (WHERE c.anonymous_alias_id IS NOT NULL AND aa.id IS NULL) AS orphan_reference,
       count(*) FILTER (WHERE aa.id IS NOT NULL AND
           (aa.account_id <> c.account_id OR aa.context_id <> c.post_id)) AS owner_or_context_mismatch
FROM public.comments c
LEFT JOIN public.anonymous_aliases aa ON aa.id = c.anonymous_alias_id;

SELECT count(*) AS total_notifications,
       count(*) FILTER (WHERE n.actor_account_id IS NULL) AS unavailable_or_system_actor,
       count(*) FILTER (WHERE n.actor_anonymous_alias_id IS NULL) AS missing_reference,
       count(*) FILTER (WHERE n.actor_anonymous_alias_id IS NOT NULL AND aa.id IS NULL) AS orphan_reference,
       count(*) FILTER (WHERE n.post_id IS NOT NULL AND n.reel_id IS NOT NULL) AS ambiguous_context,
       count(*) FILTER (WHERE aa.id IS NOT NULL AND
           (aa.account_id IS DISTINCT FROM n.actor_account_id OR
            aa.context_id IS DISTINCT FROM COALESCE(n.post_id, n.reel_id))) AS owner_or_context_mismatch
FROM public.notifications n
LEFT JOIN public.anonymous_aliases aa ON aa.id = n.actor_anonymous_alias_id;

SELECT count(*) AS currently_referenced_media,
       count(*) FILTER (WHERE references_count > 1) AS multiply_referenced_media,
       count(*) FILTER (WHERE anonymous_evidence) AS media_with_anonymous_evidence
FROM (
    SELECT p.media_id, count(*) AS references_count,
           bool_or(p.anonymous_alias_id IS NOT NULL OR a.account_type = 'anonymous'
               OR EXISTS (SELECT 1 FROM public.anonymous_aliases h
                   WHERE h.account_id=p.account_id AND h.context_id=p.id)) AS anonymous_evidence
    FROM public.posts p JOIN public.accounts a ON a.id=p.account_id
    WHERE p.media_id IS NOT NULL
    GROUP BY p.media_id
) aggregate_only;
-- Current references cannot establish that an asset has never been detached.
ROLLBACK;
