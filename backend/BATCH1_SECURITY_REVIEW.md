# Batch 1 security corrections — independent review handoff

> Superseded for current preparation status on 2026-10-15 by
> BATCH1_IDENTITY_PREPARATION.md. The 20-pass result below is historical and does
> not validate the subsequently modified source/tests. Current tests are unexecuted.

Status: source-level containment and hardening; NOT a release candidate. No WSL
transfer, database access, migration, production access or deployment performed.

## Approved offline validation

`node --test tests/batch1-security-corrections.test.js tests/batch1-source.test.js`

Result: 20 passed, 0 failed, 0 skipped. Tests use mocked routes and pure helpers;
they do not establish PostgreSQL semantics, actual concurrency, or end-to-end
non-correlation. No protection was weakened to satisfy a test.

## 1. Blocking correlation: contained, durable replacement blocked

The old post/comment target resolver mapped content to its account, inserted or
deleted account-wide blocks, removed follows and follow requests, and returned
alreadyBlocked/removed. This let a caller correlate an anonymous author with a
candidate normal profile using relationship changes and repeated requests.

Both content-reference entry points now return the same 503 unavailable response
before any database connection. There is no owner lookup, self-target response,
alreadyBlocked/removed result, account-block change, follow change, or pending
request change. Mixed account/content inputs are rejected. The unsafe resolver
branches have been removed; the remaining resolver accepts explicit profile IDs
only. Explicit normal-profile block/unblock retains its existing semantics.

This intentionally disables content-based account blocking for normal content as
well: looking up the owner just to distinguish the two modes would reintroduce a
state-dependent boundary. Normal profiles can still be blocked by accountId.
Reporting and moderator accountability paths remain unchanged.

This is honest failure, not a successful no-op. Functional durable anonymous
blocking cannot be implemented safely against the supplied incomplete schema.
No in-memory store, invented SQL table, or repurposed account blocks was added.

### Required replacement design

- Keep viewer-scoped content/context suppression separate from account blocks.
- Post targeting scopes to that conversation; comment targeting scopes to the
  participant's public alias within that conversation, never their account across
  contexts. Exact product semantics require approval before storage design.
- Internal account mapping may remain available to authorized moderation/report
  workflows, but must not affect named-profile follows, requests, block status,
  counts, notifications, or discovery as a consequence of this operation.
- Return a fixed idempotent acknowledgement on set/unset; do not expose whether a
  target or suppression previously existed. Do not special-case self-targets.
- Enforce durable suppression across listing, direct reads, comments, notifications
  and media; decide whether and how interaction restrictions apply. Enforcement
  must exist before the endpoint claims success. Add per-viewer limits without
  target-account-based timing or response differences.
- Define privacy-safe removal of suppression after content expiry/deletion without
  resolving or unblocking a real account. Review data retention and abuse limits.

### Residual account-block inference

Existing account-based visibility checks still use real ownership for privacy,
block and abuse enforcement. Blocking a candidate named account and comparing
anonymous content visibility can therefore remain an inference channel. This
patch does not claim to eliminate that reverse channel or relationship-based
private-audience inference. Decoupling those effects while retaining abuse
protection needs a reviewed policy and durable context enforcement. Do not release
mixed-mode anonymity on the strength of the passing offline tests.

## 2. Cleared identity references

Readers now check for surviving account/context aliases. If a post alias reference
is NULL but that evidence exists, serializers deny the response; named profile
counts/listings and following feeds exclude it. The shared readable-post predicate
also rejects the record, covering related reads and media access. Comments and
notification actors have equivalent history checks. No normal-profile fallback
occurs on detected corrupt anonymous identity.

This cannot distinguish a normal post from a formerly anonymous post after all
historical evidence is deleted. Application PATCH already rejects identity edits;
database-wide immutable identity and deletion policies are still mandatory.

## 3. Media and invalid aliases

- Media reuse checks treat surviving context aliases and legacy anonymous account
  type as anonymous evidence even when the post's alias reference is NULL.
- Anonymous posts with attached media cannot detach or replace it through PATCH;
  otherwise an attachment-based guard would forget its provenance. Owner soft
  deletion remains available and retains the reference.
- Invalid/missing/legacy aliases fail closed. The existing generated format is
  exactly anon_ followed by eight lowercase hex digits. Length validation prevents
  a trailing newline from passing JavaScript's end-anchor behavior. Invalid stored
  aliases are not regenerated as a way to bypass quarantine.
- Anonymous-history media responses with missing references suppress both URL and
  media ID. Existing moderation, copyright, private-access, expiry and retention
  checks are retained.

Remaining risks: direct database changes, older writers, account hard deletion,
already detached assets, duplicate uploads and previously published bytes require
durable provenance and historical reconciliation. Existing 60-second public R2
signed URLs still have their prior revocation window. No delivery mode was enabled.

## Exact sanitized schema inputs required before migration design

Provide definitions only, inside the sanitized workspace, with no rows, grants
containing credentials, connection strings, or secrets:

1. accounts: id, account_type, status, suspended_until; enum/domain definitions.
2. posts: id, account_id, anonymous_alias_id, media_id, media_url, created_at,
   expires_at, deleted_at; any existing identity/mode/history columns.
3. anonymous_aliases: id, account_id, context_id, public_alias, lifecycle columns;
   uniqueness scope, NULL behavior, foreign keys and delete/update actions.
4. comments: id, post_id, account_id, anonymous_alias_id, parent_comment_id,
   deleted_at; notifications: actor_account_id, actor_anonymous_alias_id, post_id,
   comment_id, reel_id, reel_comment_id, recipient_account_id, type, is_read.
5. blocks, follows and follow_requests: all key columns, constraints, indexes,
   triggers and deletion behavior; any existing context mute/block storage.
6. media_assets and attachment references in posts, stories, story_highlight_items,
   story_highlights, reels and normal_profiles; any provenance/history tables.
7. All associated constraints, defaults, indexes, RLS policies, triggers and trigger
   functions, cleanup/restore/account-deletion/copyright-hold functions; migration
   history/order and roles capable of changing identity/provenance fields.

Required guarantees to design after inspecting that schema: immutable per-post
identity independent of nullable aliases; valid owner/context alias references;
no silent normal fallback on deletion; durable media-context provenance surviving
detach/deletion; independent viewer/context suppression; appropriate indexes and
atomic concurrency enforcement. These are requirements, not claimed existing
constraints. No migration SQL has been invented, finalized, or executed.

## Integration requirements

Use only a separately approved disposable database/environment. Validate actual
SQL and historical records; migration compatibility; FK deletion behavior;
concurrent alias, media and blocking operations; full normal-profile APIs; all
identity/media read surfaces; abuse/report flows; Story/Highlight retention;
copyright and moderation holds. Add differential tests that compare two candidate
owner hypotheses, repeated requests, follow counts/status/lists, pending requests,
notifications, direct content and byte access. Confirm that storage outages fail
closed without false success or account-side effects.

The review archive is a changed-file overlay, not a standalone backend or a deploy
artifact. It also includes the unchanged Batch 1 offline regression test for the
approved test command. Keep the original Batch 1 review ZIP unchanged.
