# Batch 1 identity preparation — independent review required

Current cumulative compatibility preparation: see BATCH1_COMPATIBILITY_REVIEW.md
and BATCH1_CUMULATIVE_MANIFEST.json. The text below records the previous iteration;
its proposed test status does not describe the new, unexecuted compatibility suite.

Date: 2026-10-15. No tests, migrations, application commands, database connections,
network calls, installs, WSL transfers or deployments were executed in this batch.

## Current source behavior and important compatibility impact

The source-level IDENTITY_SCHEMA_READY fence is false. It is not an environment
toggle or a schema auto-detection mechanism. Default SQL emits no references to
posting_mode, author_mode or actor_mode. A review-only SQL builder can construct
the future predicates in offline tests; it does not activate them in the app.

Before verified persistent identity exists, valid owner/context aliases provide
positive anonymous evidence. Missing alias/history does NOT establish normal
identity. Therefore unclassified normal posts/comments/content-notification
actors are quarantined. Named profile post counts and following/profile post
lists exclude unclassified posts. Profiles themselves and named follow/block
relationships retain their existing semantics. Fresh normal post/comment creation
returns 503 while identity cannot be durably persisted, instead of succeeding and
creating another unclassifiable record. Normal-account -> anonymous-post creation
is separately disabled regardless of schema readiness. Existing anonymous-account
post creation is retained under its alias integrity checks.

This is a material availability limitation, intentionally not hidden behind a
normal fallback. DO NOT INTEGRATE this preparation as a drop-in functional release.
Restoring normal-content availability requires reviewed legacy classification,
mode-persisting writers and verified enforcement. Merely adding columns or flipping
the source fence is insufficient. Every post/comment/notification writer, including
Reel notification writers and system actors, must be reviewed before that change.

## Record-level quarantine

publicAuthor returns null for an invalid/unclassified record; query errors still
flow to existing route error handlers. Shared SQL checks alias owner/context and
format before LIMIT/counts. Lists defensively omit unexpected invalid rows rather
than failing the entire response. Direct unavailable identity returns 404. Cursors
use the last scanned page row so defensive omission does not repeat the same
malformed record. SQL filtering is primary; a defensive short page is preferable
to leaking identity. Counts and pagination require real SQL integration testing.

Notification list/unread queries share actor eligibility. Parent post/comment
integrity applies to interaction notifications. Actorless/system notifications
retain their existing behavior. Explicitly non-content normal-account notifications
are not inferred from a missing post alias; they concern a named account action.
Mixed post/Reel alias contexts fail eligibility. The supported generated alias
format remains exact; unsupported legacy formats stay quarantined, not relabeled.

Media presentation suppresses identity-invalid records. Fresh write responses
mark validation internally after existing checks; no request parameter supplies
that marker. Shared media access queries inherit the stricter post eligibility.
No existing block/private-access/moderation/copyright/expiration checks were removed.
Actual durable provenance enforcement and account-deletion SQL were NOT changed.

## Drafts and dependencies

- migrations/20261015_batch1_identity_expand.sql: additive, one-shot, nullable
  fields without defaults/backfill; reviewed execution and local-test guards.
- migrations/20261015_batch1_identity_preflight.sql: read-only aggregate queries
  against existing columns only. No rows, identifiers or classifications returned.
- migrations/20261015_batch1_identity_enforce.sql: intentionally raises an error;
  proposed guards are inside a non-executable comment. Installed triggers, role
  privileges and deletion interactions are missing, so enforcement is not finalized.
- migrations/20261015_batch1_viewer_post_suppression.sql: separately guarded table
  draft, not an activated endpoint. See BATCH1_POST_SUPPRESSION_DESIGN.md.
- BATCH1_MEDIA_PROVENANCE_DEPENDENCIES.md: exact missing evidence and proposed
  durable guarantees. No guessed media trigger/permission implementation.

Existing alias UNIQUE(account_id,context_id) and UNIQUE(public_alias,context_id)
are reused. Existing SET NULL actions and media triggers are not blindly replaced.
NULL identity columns deliberately remain quarantined. No broad data migration or
claim of database-enforced identity is made by this preparation.

## Changed/new files in this preparation

Modified: services/postIdentity.js, services/mediaPlaybackReference.js,
routes/posts.js, routes/profiles.js, routes/search.js, routes/saved.js,
routes/comments.js, routes/notifications.js, tests/batch1-source.test.js,
tests/batch1-security-corrections.test.js, BATCH1_SECURITY_REVIEW.md.

New: services/identitySchemaReadiness.js; the four migration drafts listed above;
tests/batch1-identity-integrity.test.js; tests/batch1-record-quarantine.test.js;
BATCH1_POST_SUPPRESSION_DESIGN.md; BATCH1_MEDIA_PROVENANCE_DEPENDENCIES.md;
this review document.

## Exact proposed offline command — NOT executed

node --test tests/batch1-source.test.js tests/batch1-security-corrections.test.js tests/batch1-identity-integrity.test.js tests/batch1-record-quarantine.test.js

Coverage: closed schema fence, no uninstalled-column references, no missing-alias
normal inference, mixed-mode creation disabled before DB access, native anonymous
creation, malformed and contradictory records, mixed valid/corrupt pages,
notification consistency, database error separation, normal block behavior and
existing media safeguards. VM mocks cannot prove PostgreSQL constraints or races.
Earlier 20-test success applies to the previous snapshot, not these modified files.

## Release blockers

Verified legacy classification (especially missing historical aliases); installed
trigger/FK bodies and role permissions; account deletion/report-retention behavior;
mode-persisting writes; complete enforcement validation; durable media provenance;
viewer suppression semantics/enforcement; and unresolved named-block/private-audience
reverse correlation. Keep creation fences and safe readers during forward repair.
Do not roll back to account-type/alias-presence readers after mixed-mode data exists.
