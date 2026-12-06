-- BLOCKED REVIEW PROPOSAL. NOT A FINALIZED OR INSTALLABLE MIGRATION.
-- Missing: installed trigger/FK definitions, runtime/migration role permissions,
-- account deletion ordering for comments/notification actors, legacy resolution.
DO $blocked$
BEGIN
    RAISE EXCEPTION 'Identity enforcement is incomplete; dependency review required';
END;
$blocked$;

/* NON-EXECUTABLE REVIEW BODY: no trigger is installed by this file.

Proposed post guard, after approved legacy classification and column readiness:

CREATE FUNCTION public.basubasa_post_identity_guard_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $guard$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.id, NEW.account_id, NEW.posting_mode,
               NEW.anonymous_alias_id, NEW.created_at, NEW.expires_at)
           IS DISTINCT FROM
           ROW(OLD.id, OLD.account_id, OLD.posting_mode,
               OLD.anonymous_alias_id, OLD.created_at, OLD.expires_at) THEN
            RAISE EXCEPTION 'Post identity and lifetime are immutable'
                USING ERRCODE = '23514';
        END IF;
        IF OLD.posting_mode IS NULL THEN
            -- Quarantine is retained; soft deletion must remain possible.
            -- Media attachment to quarantine also needs the provenance guard.
            RETURN NEW;
        END IF;
    END IF;
    IF NEW.posting_mode IS NULL OR NEW.posting_mode NOT IN ('normal','anonymous') THEN
        RAISE EXCEPTION 'Explicit post identity required' USING ERRCODE='23514';
    END IF;
    IF NEW.posting_mode='normal' THEN
        IF NEW.anonymous_alias_id IS NOT NULL THEN
            RAISE EXCEPTION 'Normal post cannot reference an alias' USING ERRCODE='23514';
        END IF;
        PERFORM 1 FROM public.normal_profiles WHERE account_id=NEW.account_id FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Normal profile required' USING ERRCODE='23514';
        END IF;
    ELSE
        PERFORM 1 FROM public.anonymous_aliases aa
        WHERE aa.id=NEW.anonymous_alias_id AND aa.account_id=NEW.account_id
          AND aa.context_id=NEW.id FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Anonymous alias ownership/context mismatch' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$guard$;

Proposed alias guard:

CREATE FUNCTION public.basubasa_alias_identity_guard_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $guard$
BEGIN
    IF ROW(NEW.id,NEW.account_id,NEW.context_id,NEW.public_alias)
       IS DISTINCT FROM ROW(OLD.id,OLD.account_id,OLD.context_id,OLD.public_alias) THEN
        RAISE EXCEPTION 'Alias identity is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$guard$;

Installation/validation deliberately omitted. Required reviews:
- Trigger coverage across all writers and INSERT/UPDATE paths, and lock ordering.
- Existing post alias ON DELETE SET NULL must encounter the immutable post guard;
  deletion then fails transactionally while a classified post references it.
- Comments/notifications persist author_mode/actor_mode independently. A deleted
  alias must never turn these modes normal. Exact removal/quarantine behavior is
  pending verified FK actions and account deletion/report-retention review.
- Do not assume the post guard alone covers comments, notifications or Reels.
- Prevent application roles from disabling triggers, TRUNCATE bypass, changing
  function definitions or overriding replication behavior. Role names unknown.
- Alias-format policy remains at reader quarantine pending legacy review; do
  not invent a database format constraint from the current eight-hex generator.
- Preserve all existing media guard/cleanup/copyright functions and triggers.
- No blanket FK replacement, broad backfill, or mode defaults.
- No downward migration to alias-presence/account-type readers after mixed-mode
  data exists. Roll back the transaction before commit; afterward use reviewed
  forward repair with creation closed and safe readers retained.
*/
