-- Stage 3D: enforce safe highlight retention at attachment time.
-- Execute only via the guarded disposable socialapp_test WSL installer.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.basubasa_highlight_owner_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $guard$
DECLARE
  highlight_owner uuid;
  story_owner uuid;
  story_media uuid;
BEGIN
  SELECT h.account_id INTO highlight_owner
    FROM public.story_highlights h
   WHERE h.id=NEW.highlight_id AND h.deleted_at IS NULL
   FOR SHARE OF h;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Highlight unavailable' USING ERRCODE='23514';
  END IF;

  SELECT s.account_id, s.media_id INTO story_owner,story_media
    FROM public.stories s
   WHERE s.id=NEW.story_id AND s.deleted_at IS NULL
     AND s.expires_at > clock_timestamp()
   FOR SHARE OF s;
  IF NOT FOUND OR story_owner IS DISTINCT FROM highlight_owner THEN
    RAISE EXCEPTION 'Only the owning account may retain an active Story'
      USING ERRCODE='23514';
  END IF;

  -- Same media-row lock used by Stage 3C cleanup queue transitions.
  -- No highlight can revive a Story after cleanup has started.
  PERFORM 1 FROM public.media_assets m
   WHERE m.id=story_media AND m.owner_account_id=highlight_owner
     AND m.deleted_at IS NULL AND m.status='ready'
   FOR UPDATE OF m;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM public.basubasa_media_cleanup_queue q
     WHERE q.media_id=story_media AND q.state IN ('tombstoned','retry','complete')
  ) THEN
    RAISE EXCEPTION 'Story media is no longer retainable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.basubasa_highlight_owner_guard_v1() FROM PUBLIC;
