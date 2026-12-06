# Batch 1 review handoff

Scope: sanitized source changes only. No WSL integration, database access,
migration execution, network calls, or deployment is authorized by this handoff.
React work remains out of scope; this batch is not a complete backend release candidate.

## API behavior

- POST /api/posts accepts optional postingMode: normal or anonymous.
- Omitted mode preserves the account-type default. Anonymous accounts cannot
  request normal posting; normal posting requires an existing normal profile.
- lifetime accepts exactly 24h, 7d, 30d, forever for either mode, default forever.
  Expiry uses database CURRENT_TIMESTAMP plus a fixed number of hours; forever
  is NULL. No client-controlled absolute expiry is accepted as the lifetime.
- PATCH rejects mode, lifetime, expiry, or alias mutation. Content/media edits
  and owner deletion remain available subject to existing availability rules.
- Posts use their existing anonymous_alias_id as their identity marker. The
  owner account ID continues to govern private access and accountability.
- Named profiles/counts and following feeds exclude anonymous posts. Main feed,
  direct reads, search and saved lists retain them with alias-only authors.
- A normal account replying within its own anonymous post keeps that alias.
  Other normal participants remain normal. This is not a new general-purpose
  anonymous-comment selector.
- Missing, malformed or mismatched aliases never fall back to normal profiles.
  Serializers reject the response; media/related-read queries exclude invalid
  post identity. The current alias format is the existing anon_ plus eight hex
  digits. Older formats, if present, need a schema/compatibility review.
- Post-linked interaction notifications and unread counts share availability
  filtering. System/moderation notification behavior is retained. Reel alias
  notifications retain their reel context.
- Private-account rules still apply to anonymous posts. Blocking status codes
  for writes remain 403 after private/availability checks; hidden reads use 404.
- Identity-bearing JSON responses use private/no-store and Vary: Authorization.

## Media precautions and limits

Post writes lock the owned asset before checking identity-context reuse. An
anonymous post cannot attach an asset referenced by another post; normal posts
cannot attach an asset currently referenced by an anonymous post. Deleted and
expired post references are included. The conflict returns 409 and requires a
fresh upload. Anonymous responses accept only canonical opaque media addresses.
Existing public/private/local delivery checks now reject invalid post aliases.

This route-level guard is not a permanent media provenance ledger. Detaching
media removes the reference, and other/older writers or direct database writes
do not use this helper. Durable provenance and DB-wide concurrency enforcement
need schema review before integration. Previously published bytes, identical
uploads, and recognizable content can still correlate identities.

Public R2 delivery still uses the existing 60-second signed redirect. Issued URLs
can remain usable briefly after expiry or revocation. Strict byte-level cutoff
requires a separately reviewed delivery change. No worker or delivery flag was
enabled. Story/Highlight expiry, retention, attachment exclusivity, moderation,
copyright holds and cleanup systems were not replaced.

## Migration requirements (not finalized SQL)

No migration was created or executed. Required sanitized schema-only inputs:

- posts, anonymous_aliases, accounts, normal_profiles, comments, notifications,
  media_assets, reactions, saved_posts, follows, blocks, and referenced enums;
- their constraints, foreign keys, indexes, defaults, triggers and functions;
- relevant media attachment, cleanup, restore and retention functions, and the
  actual migration ordering mechanism. No rows or credentials are needed.

Confirm alias uniqueness on (account_id, context_id) and (public_alias,
context_id), both assumed by the existing alias model. Confirm normal-account
aliases are permitted. Plan ownership/context integrity for post, comment and
notification alias references without silently rewriting legacy identities.
Review persisted mode integrity if alias deletion can clear references: a NULL
alias on a normal account cannot by itself prove that a post was never anonymous.
Review durable media context provenance so removing a post attachment cannot
permit later re-identification. Verify UUID and timestamp types/defaults, expiry
constraints, and notification reel_id compatibility. Add indexes only after
checking the existing schema. Preserve cleanup/retention/copyright triggers.

Reels use the shared alias helper too: its conflict strategy now uses ON CONFLICT
DO NOTHING plus an existing-context lookup, avoiding transaction-aborting
uniqueness exceptions. PostgreSQL concurrency tests are still required.

## Validation and integration blockers

Approved offline run: `node --test tests/batch1-source.test.js` completed with
12 passed, 0 failed, 0 skipped. No integration tests were executed.

The offline suite is tests/batch1-source.test.js, exposed as test:batch1:source.
It imports only pure helpers and uses VM mocks for application routes. It does
not load dotenv or db.js, start a server, or make network requests. It covers
syntax, lifetime validation, alias serialization, collision behavior, media
ownership/context checks, creation/detail/reply/notification behavior, cache
headers and anonymous media references. Mocked SQL does not prove SQL correctness,
database constraints, transaction isolation, or actual privacy enforcement.

Before integration, run separately authorized isolated integration coverage for:

1. Both modes and all four lifetimes, exact expiry boundary, immutable mode/expiry.
2. Concurrent alias creation/collisions and simultaneous cross-mode media attachment.
3. Main/following/profile/search/saved/detail/comment/reply/notification responses,
   including malformed aliases and normal owners with anonymous post contexts.
4. Owner, follower, pending follower, outsider and guest access; blocks in both
   directions, suspension/deletion, privacy changes and revocation.
5. Media metadata and bytes after expiry; moderation denial, copyright holds,
   Story expiry, retained Highlights, and media cleanup/restore races.
6. Legacy clients and anonymous accounts, Reel notifications and alias behavior.

Existing integration suites load .env.test, connect to PostgreSQL and may truncate
tables. They are not approved for execution here. Base schema and a lockfile are
absent, so reproducible database integration remains blocked. No dependencies were
added. Never revert to account-type-only readers once mixed-mode posts exist:
that rollback would expose normal-account anonymous authors.
