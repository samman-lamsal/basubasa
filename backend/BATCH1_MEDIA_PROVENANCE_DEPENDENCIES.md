# Durable media provenance — implementation stopped at dependencies

Date: 2026-10-15. Structural basis: reviewed 20261014 schema brief. No provenance
enforcement SQL has been finalized or executed. Existing attachment, detachment
containment, cleanup, reporting, moderation and copyright protections remain.

## Verified evidence

media_assets has unique object-key/storage identity indexes. posts.media_id uses
ON DELETE SET NULL. Current attachment references therefore cannot establish
first use or survive all detachment/deletion paths. The brief does not supply
installed media trigger-function bodies. Local SQL source is evidence of intended
implementation, not confirmation of installed staging definitions.

## Required sanitized definitions before enforcement work

1. Installed trigger definitions and function bodies for posts, media_assets,
   normal_profiles, reels, stories and any attachment/restore/cleanup tables.
   Compare particularly basubasa_media_attachment_guard_v1,
   basubasa_cleanup_assert_attachable_v1, basubasa_story_exclusive_other_attach_v1,
   basubasa_story_media_ownership_guard_v1 and cleanup/retention guards found in
   the local migration sources. Names/versions must be confirmed by staging.
2. Complete media_assets storage_provider/object_key types, nullability, constraints,
   key/owner mutation permissions, and all foreign-key deletion actions.
3. Runtime, migration and maintenance role attributes and grants, including table
   ownership, function ownership/SECURITY DEFINER settings, TRUNCATE rights, trigger
   disabling rights, replication role privileges and RLS policy/bypass posture.
4. Installed account-deletion ordering and evidence-retention requirements. Local
   accountDeletionSafe deletes posts before accounts, but comment/notification alias
   FK interactions and hard-deletion ordering need separate verification.
5. Aggregate legacy attachment counts and explicit treatment of unknown detached
   history, conflicting contexts and assets previously shared across features.

No credentials, real row samples or production inspection are needed or authorized.

## Proposed guarantees, not implemented database structures

A write-once ledger binds a media UUID and immutable storage identity to normal
use, one anonymous post context, or quarantine. It must outlive post detachment,
post deletion and media-row deletion; cascading FKs must not erase provenance.
Normal reuse within approved named identity may remain possible; anonymous reuse
in another post context must not. New UUIDs with an old storage key must not reset
classification. Physical removal/key retirement and any eventual ledger retention
limit require an explicit reviewed policy, not an automatic cleanup shortcut.

Record binding atomically with attachment, lock assets in deterministic order,
and enforce across all writers. Guard asset owner/key mutation and alternate
Story/Reel/avatar paths too. Deny ledger update/delete/truncate to application
roles; do not assume role names or that a row trigger prevents TRUNCATE.

Retain all existing approval, safety, copyright-hold, restoration, Story/Highlight
exclusivity and cost/retention checks. Historical binding is not equivalent to a
live reference and must not automatically retain media bytes forever. Handle DB
errors transactionally; never make cleanup succeed by dropping integrity checks.

## Pending compatibility and tests

Detachment can be safely re-enabled only after the durable ledger is validated.
Until then the temporary anonymous detach/replace refusal stays. Existing public
R2 signed URLs retain their known expiry/revocation window. Similar uploaded bytes
can correlate identities even with distinct keys; provenance cannot promise total
unlinkability. Test concurrent attach/detach/rebind, delete/recreate/key mutation,
all feature attachments, account deletion, restore and moderation/copyright races
in a separately approved isolated database after definitions are verified.
