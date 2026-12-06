# Batch 1 writer / SQL-draft reconciliation (REVIEW ONLY, 2026-10-31)

Nothing here was executed against a database. Source was the sanitized upload;
`[REDACTED_*]` placeholders were not interpreted. This document approves no migration.
IDENTITY_SCHEMA_READY=false, IDENTITY_WRITERS_READY=false, RELEASE=NO_GO.

## Writer contract found in source (all via `postIdentity.identityInsert`)
| Writer | kind | mode source | alias context | Gate |
|---|---|---|---|---|
| routes/posts.js POST / | post | options.mode (normal needs SCHEMA_READY; normal->anonymous 503) | post id | closed SQL when both fences false |
| routes/reactions.js | notification | freshActorMode(accountType, alias, anonymousOwner) | post id | same transaction as reaction |
| routes/follows.js (2 writers) | notification | constant "normal" (route restricted to normal accounts) | none | - |
| routes/reels.js reaction | notification | freshActorMode | reel id | same transaction |
| routes/reels.js comment | reelComment + notification | freshActorMode; normal needs SCHEMA_READY | reel id | same transaction |
| Post Comment writer | comment | NOT PROVIDED | post id | lives in services/createComment.js / createCommentV2.js, not routes/comments.js |

## Findings
1. routes/comments.js has no identityInsert call; it selects createComment or createCommentV2 by
   fence. Existing test `batch1-phase2d6 ... all recognized application writer routes` therefore
   FAILS against this source (it expects the call in routes/comments.js). Not edited: the real
   writer files are missing. The previous verifier signal for comments (`createCommentHandler`
   substring) proved nothing and is replaced.
2. Reel comment READER ignored author_mode (`NULL::text AS identity_mode` and an alias-required
   WHERE), so normal Reel comments would stay invisible even after readiness. Fixed behind the
   schema fence only (identityPolicy.reelCommentReader/reelCommentMode). Closed-fence SQL
   conditions are unchanged.
3. Reel reply parents were not identity-checked. Added a schema-fenced eligibility check
   (policy.reelComment). Closed-fence behavior unchanged.
4. Draft post guard (enforce.sql, non-executable): does not require posting_mode='normal' to match
   accounts.account_type='normal', which readers require. The application enforces it via
   freshActorMode; the database would not.
5. Draft post guard raises on NULL -> mode UPDATE; this blocks the classification phase (already
   noted in classification.sql). Must be reconciled with a restricted classification principal.
6. No guard is drafted for comments, reel_comments or notifications. Writers persist modes but
   nothing in SQL rejects NULL/mismatched values. The previous verifier mapped both known trigger
   names onto four guard checks; that was wrong and has been removed.
7. Writer-first fence semantics: identityInsert writes mode columns when EITHER fence is true, so
   expand.sql must be installed in every target database before WRITERS_READY changes. Named
   (normal) creation stays 503 until SCHEMA_READY, which is consistent with quarantined readers.
8. expand.sql and readiness_preflight.sql are consistent: varchar(10) <-> atttypmod 14; nullable,
   no default (a default would infer identity for old writers). CHECK ... NOT VALID constrains
   non-NULL values only. Lock behavior and role grants unverified.
9. Notification context for Reel comment notifications is reel_id (post_id NULL, reel_comment_id
   set), matching the alias context reel id and COALESCE(post_id, reel_id) in the policy.

## Not reconciled (missing evidence)
Installed trigger/function/FK bodies, runtime/migration role grants, account-deletion and
report-retention behavior, old/new writer bridge, DB-side comment functions
(basubasa_comment_edit_v2/delete_v2, signedRead 'comments'), other reel_comments readers
(routes/reels.js selects near the profile/comment-list paths that do not call publicAuthor).
