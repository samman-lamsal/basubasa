# Viewer-scoped Hide this post — inactive design, 2026-10-15

No endpoint is mounted, no suppression query is active, and the existing uniform
503 for content-based account blocking remains. Named-account blocks/follows and
private-account access are unchanged. This is suppression, not account blocking.

## Proposed scope and API (requires independent implementation review)

PUT /api/posts/:postId/hidden and DELETE /api/posts/:postId/hidden authenticate
the viewer. The only target is the post UUID; reject account IDs, alias IDs and
unexpected body fields. The server obtains viewer_account_id from authentication.
Successful idempotent responses contain only success:true. They never contain
alreadyHidden, removed, author IDs, account-block state or named-profile data.

Valid-shape missing/inaccessible targets must produce the same acknowledgement as
available targets, with no account resolution or mutation. Creation can use a
parameterized INSERT ... SELECT from the existing authorized post query; absent
targets insert nothing without claiming an account was blocked. DELETE scopes only
to (authenticated viewer, post_id). Catch only documented concurrent target-deletion
FK races for equivalent acknowledgement; unexpected DB errors remain errors.

The proposed table has PK(viewer_account_id,post_id), a viewer account FK and post
FK with cascades, and a post_id index. The draft does not install grants or RLS
policies: actual runtime roles are still unknown. Verify actor-level authorization
at every caller. Apply viewer-level rate limits and a concurrency-safe storage cap
without exposing target-existence-dependent quota responses. Cap policy is pending.

## Read enforcement required before activation

- Filter hidden posts before LIMIT and keyset cursor selection in main feed,
  search, saved lists and any eligible profile/following queries.
- Exclude ordinary direct post, comment/reply/reaction reads and linked content
  notifications; use the same eligibility in unread counts.
- Preserve owner deletion and reporting/moderation access. Reporting may use a
  known post ID under its existing authorization rules even while personally hidden.
- Do not mutate follows, follow requests, account blocks or another viewer's rows.
- Decide whether hiding is visibility-only or prevents new interactions. Do not
  silently introduce author-wide restrictions.
- Media suppression must respect the referencing post context. Asset-only public
  URLs, shared normal attachments, and an already-issued signed URL cannot provide
  a strict per-post hiding guarantee. Review context-bound delivery first. Never
  bypass approval, copyright, account privacy or media retention to implement hiding.
- No per-actor mute across comments or posts in this scope. That is a separate policy.

## Privacy limits and decisions

Existing named-account blocking still affects real-account-based visibility; this
design does not remove reverse correlation. Private follower access also creates
inference opportunities. Keep mixed-mode creation closed pending audience policy.
Decide direct-link behavior, hide/unhide discovery UI, quotas, media guarantees and
interaction semantics before activation. The draft storage alone is not a feature.

## Verification (not executed)

Compare candidate-owner hypotheses across repeated hide/unhide requests. Assert
unchanged named follow/block state, counts, pending requests and notifications.
Test unavailable/private/deleted/expired targets, cross-viewer attempts, quota
concurrency, FK deletion races, pagination, media and permitted reporting. Test DB
outages separately from target absence. The original follow/block APIs must retain
their semantics. A migration, a mounted endpoint and independent integration
approval are all required; none occurred in this preparation batch.
