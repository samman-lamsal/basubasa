-- REVIEW-ONLY catalog preflight. Not executed. Does not certify enforcement.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '10s';
DO $review$
BEGIN
    IF current_database() <> 'socialapp_test' OR inet_server_addr() IS NOT NULL THEN
        RAISE EXCEPTION 'Isolated local socialapp_test required';
    END IF;
END;
$review$;

-- References catalog metadata only: safe before identity columns are installed.
-- Presence is necessary, NOT sufficient. Nullable columns and CHECK IN(...) do
-- not establish immutable identity or ownership/context enforcement.
WITH expected(table_name, column_name) AS (
    VALUES ('posts','posting_mode'), ('comments','author_mode'), ('reel_comments','author_mode'), ('notifications','actor_mode')
)
SELECT count(*) AS expected_columns,
       count(a.attname) AS present_columns,
       count(*) FILTER (WHERE a.atttypid = 'character varying'::regtype
                         AND a.atttypmod = 14) AS varchar10_columns
FROM expected e
LEFT JOIN pg_namespace ns ON ns.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = ns.oid AND c.relname = e.table_name
LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = e.column_name
                          AND a.attnum > 0 AND NOT a.attisdropped;

SELECT count(*) AS noninternal_triggers,
       count(*) FILTER (WHERE t.tgenabled = 'D') AS disabled_triggers
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace ns ON ns.oid = c.relnamespace
WHERE ns.nspname = 'public' AND c.relname IN
    ('posts','comments','notifications','anonymous_aliases','media_assets')
  AND NOT t.tgisinternal;

-- Actual trigger/function bodies, FK actions, owners/grants, deletion ordering,
-- immutable legacy evidence and synthetic concurrency results still require
-- separately reviewed sanitized metadata. These aggregate counts cannot set
-- IDENTITY_SCHEMA_READY or fulfill identityTransition.js by themselves.
ROLLBACK;
