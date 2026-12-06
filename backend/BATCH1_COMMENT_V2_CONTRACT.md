# Batch 1 Comment V2 contract reconciliation (REVIEW ONLY, 2026-10-31)

Nothing executed against a database. `basubasa_comment_create_v2` is NOT installed or
approved; this change does not add, imply or claim it. IDENTITY_SCHEMA_READY=false,
IDENTITY_WRITERS_READY=false, RELEASE=NO_GO. Not a security acceptance.

## Findings
1. Post Comment creation is a database routine, not JS. V1 (`basubasa_comment_create_v1`)
   is selected while either fence is false; V2 only when BOTH are strictly true
   (routes/comments.js, lazy require). JS persists no author_mode or notification
   actor_mode for Post comments; that happens inside SQL that has not been supplied.
2. V1 is anonymous-only by construction (response must carry a valid 13-char alias; a named
   result is rejected with 500, never relabeled). Preserved unchanged.
3. V2 accepted `authorMode` from the request body and checked only membership in
   {normal, anonymous}. The Reel comment writer derives mode from the account type. Fixed:
   V2 now requires authorMode === authenticated accountType before signing or any query
   (anonymous account can never be "normal"; mixed-mode comments stay disabled).
   DECISION NEEDED: a normal account replying anonymously on its own legacy anonymous
   post is rejected by this rule. Allow it only after the routine's owner-reply semantics
   and audience policy are reviewed.
4. Writer-first staging gap: with WRITERS_READY=true and SCHEMA_READY=false, comments still
   use V1. If V1's SQL does not write author_mode / actor_mode, anonymous comments created
   during staging stay NULL and are quarantined once readers open (policy requires an
   explicit mode). Needs V1 body review before any writer-first rollout.
5. At full cutover V2 must already exist, be approved and be granted; otherwise comment
   creation fails (500 / missing routine). Verifier now reports routine presence only.
6. Lock protocol: commentV2AccountScopedGate acquires account-scoped locks only when both
   fences are true; its source warns against enabling with writers on the old global
   advisory protocol. Those writers' conversion and ./accountScopedCoordination are unreviewed.
7. Idempotency differs: Post comments use a UUID Idempotency-Key bound by an HMAC proof;
   Reel comments use UUIDv7 receipts via createRequestTransaction. Both bind the account
   type; neither lets the client choose identity (after fix 3).

## Contract matrix
| | Post V1 | Post V2 | Reel comment |
|---|---|---|---|
| Mode source | DB (unseen) | account type, must equal authorMode | freshActorMode(accountType) |
| Persistence | DB routine | DB routine (unapproved) | JS INSERT via identityInsert("reelComment") |
| Notification actor_mode | DB (unseen) | DB (unseen) | JS identityInsert("notification") same txn |
| Named comments | not_ready | routine-dependent | 503 until SCHEMA_READY |
| Alias context | post id | post id | reel id |

## Stale existing tests (not edited; they describe the pre-routine direct-INSERT design)
- batch1-phase2d6 "all recognized application writer routes call allowlisted helper":
  expects identityInsert in routes/comments.js.
- batch1-phase2d7 "writer-only readiness persists anonymous Post Comment...": expects
  INSERT INTO comments through routes/comments.js. Likewise "Post, Comment, and Reel gates...":
  expects `author?.type === "normal" && !IDENTITY_SCHEMA_READY` in routes/comments.js.
  Replace with routine-level acceptance tests once SQL is supplied.

## Acceptance blockers (do not guess)
- Installed bodies, owners, SECURITY DEFINER/search_path and role grants of
  basubasa_comment_create_v1, basubasa_comment_edit_v2, basubasa_comment_delete_v2, and the
  unapproved create_v2 draft.
- Whether any of them persist author_mode / actor_mode and enforce alias ownership/context.
- signedRead('comments') policies; comment/notification guards; FK actions and account deletion.
- Unreviewed modules: commentCreateV2Contract, commentCreationProof, accountScopedCoordination,
  readCapability, accessTokenPolicy, db, middleware.
