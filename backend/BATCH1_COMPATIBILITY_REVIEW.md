# Batch 1 cumulative compatibility preparation

Date: 2026-10-15. REVIEW ONLY. No tests, application commands, database queries,
migrations, network access, WSL transfers or deployments were executed in this
iteration. The previous 29-test result does not validate these new changes.

## Baseline and cumulative reconciliation

Read the independently reviewed identity-preparation report from reference/.
Compared the original reference ZIP with SOURCE_HASHES.json: 227 source files
matched their recorded original hashes. db.js was deliberately not read or
hashed. Archive paths and link metadata were checked before selected entries
were read. No reference source was extracted over the working source.

The original post/comment writers selected identity from authenticated account
type, but that source alone does not prove historical deployment coverage,
account-type immutability, absence of alternate writers, or any row's identity.
It is not a normal-identity backfill authorization.

BATCH1_CUMULATIVE_MANIFEST.json lists current replacement/addition files against
the original baseline, with original and current SHA-256 hashes. It unions all
three earlier review manifests and this iteration, retaining the latest source.
Use the current files listed there as ONE cumulative review set. Prior ZIPs are
historical artifacts, not a sequence of patches to install. No new ZIP is created.
The manifest omits its own checksum and does not include reference inputs.

## Implemented application preparation

- services/postIdentity.js: allowlisted identity INSERT fragments emitted only
  under schema readiness, and explicit fresh-action actor mode validation. These
  helpers are not historical classifiers and accept no arbitrary column names.
- routes/posts.js: ready-state post INSERT persists posting_mode in the same
  transaction as alias/media checks. Native anonymous creation keeps its closed-
  schema SQL. Normal creation remains blocked until readiness is verified.
- routes/comments.js: parent post selection uses identity eligibility and durable
  mode when ready; parent replies require eligible parent comments. Ready-state
  comment INSERT persists author_mode, and the same transaction persists actor_mode
  on comment/reply notifications. Anonymous owner replies retain their alias.
- routes/reactions.js: ready-state notification actor_mode; reaction, alias and
  notification work share a transaction. A post row lock serializes reaction
  updates on that post. Notification failure rolls back the reaction.
- routes/follows.js: both direct-follow and accepted-request notification writers
  persist normal actor_mode when ready. Existing locks, relationships and private
  follow-request rules are retained.
- routes/reels.js: reaction and comment/reply notifications persist actor_mode
  when ready. Reel reaction and notification operations now share one transaction
  with a Reel row lock. Existing Reel comment transaction remains in use. No Reel
  comment schema was invented; its durable identity lifecycle is still a review
  dependency before shared notification enforcement can be enabled.
- routes/notifications.js: in ready-state, named non-content actor serialization
  cannot overwrite an inconsistent persisted mode with normal. The SQL eligibility
  predicate likewise requires explicit normal actor_mode for that path.

Identity SQL remains independent of request-provided readiness or mode fragments.
Normal-account anonymous post creation remains rejected regardless of readiness.
No HTTP parameter, environment variable or evidence JSON activates the gate.

## Historical classification and readiness preparation

services/historicalIdentityEvidence.js is a pure review helper with an EMPTY
default evidence registry. It classifies valid matching aliases as anonymous;
normal candidates require one reviewed creation attestation bound to record kind,
record ID, account and context, with a source digest and review reference. Lost
aliases, conflicting history, mismatches and unsupported formats remain unknown.
This helper handles context-bearing content identities, not actorless/system or
context-free follow notification migration. Those require separate lifecycle
evidence. The helper does not authenticate external evidence, import it or update
any database; only independent review can establish the evidence's trust.

services/identityTransition.js enumerates the required cutover review evidence.
Its report is advisory: even all checks supplied as true cannot change runtime
readiness. A reviewed verifier tying installed definitions, permissions and the
application version to that evidence is still blocked on missing metadata.
services/identitySchemaReadiness.js remains source-closed. No fake migration marker
or column-presence check is treated as proof of enforcement.

SQL drafts:
- Existing identity_expand: nullable default-free columns, no broad backfill.
- Existing identity_preflight: aggregate identity/attachment checks.
- New identity_readiness_preflight: catalog-only aggregate column/trigger checks;
  safe to inspect before columns exist, but NOT sufficient readiness evidence.
- New identity_classification: deliberately blocked; specifies evidence-bound,
  bounded, resumable NULL-to-mode classification with restricted privileges.
- Existing identity_enforce: remains blocked. Its immutable-update sketch must be
  reconciled with the controlled classification phase, notification/system actor
  lifecycle and actual installed deletion/role behavior before installation.
- Viewer suppression stays a separate inactive draft. Media provenance enforcement
  remains blocked under BATCH1_MEDIA_PROVENANCE_DEPENDENCIES.md.

## No-outage transition requirements (not executed)

1. Keep this preparation out of the working backend until the whole cutover is
   verified. The currently closed gate still excludes unclassified normal content.
2. Verify exact original/current baseline, deployed writer versions, installed
   functions/FKs/roles, all alternate writers and evidence cohorts using sanitized
   metadata and aggregate counts only.
3. Expand compatible nullable columns under bounded lock/statement timeouts. A
   lock timeout means abort/retry, not removal of safeguards. Avoid table rewrites,
   global defaults, broad updates and long validation transactions.
4. Cover concurrent old/new writers BEFORE final required-mode enforcement. A DB
   compatibility bridge cannot infer missing identity from alias absence; it needs
   verified writer semantics and reviewed privileges. No bridge is invented here.
   If a safe bridge or coordinated cutover cannot be established, no-outage is
   unproven and must not be promised.
5. Persist modes from all identified writers; classify historical cohorts only
   from approved evidence, in bounded resumable transactions. Recheck observed
   owner/context/alias and conflicts under locks. Reconcile counts and new writes.
6. Validate immutable ownership/context enforcement, alias/account deletion and
   role restrictions. Unknown legacy rows may remain nullable/quarantined; enforce
   explicit mode for NEW writes without forcing unknown history to normal.
7. Accept historical availability results and separately verify safe readers,
   counts/cursors, DB errors and every writer against the exact schema. Only then
   implement/review the readiness verifier and coordinated normal-content cutover.
8. Keep mixed-mode publishing disabled pending audience policy and privacy review.
   Remove temporary classification/compatibility privileges after reconciliation.

Do not deploy new-column readers before expansion or simply flip the source fence.
No outage-free rollback to an identity-unsafe reader is promised. Before commit,
rollback the migration transaction; afterward use reviewed forward recovery, keeping
durable identities and fail-closed readers. Review retained previous writer support
before claiming application rollback compatibility.

## Preserved safeguards and unresolved risks

Named-account block/follow semantics are unchanged; reverse-correlation through
anonymous visibility remains unresolved. Private posts are not made public. No
Stories, Highlights, copyright, moderation, account-deletion or media enforcement
source was removed or replaced. Existing alias helpers, media guards, lifetime
choices, ownership and shared access checks remain part of the cumulative set.
Cross-feature regressions still require testing; preservation is not test proof.

The new reaction row locks serialize writes per post/Reel and may increase lock
contention. Verify ordering against installed triggers and concurrent blocking,
deletion and moderation. Notification insertion failures now roll back reaction
changes deliberately; clients receive the existing failure response.

Missing blockers: historical attestations/deployment evidence; installed trigger
and FK definitions; runtime/migration/maintenance grants; account deletion and
report retention behavior; alternate writers/imports; Reel comment/notification
lifecycle metadata; old/new writer bridge; actual enforcement and readiness
verifier; provenance, suppression and anonymous audience policy. No new dependency
installation is required for these offline preparations.

## Proposed test command — NOT RUN

node --test tests/batch1-source.test.js tests/batch1-security-corrections.test.js tests/batch1-identity-integrity.test.js tests/batch1-record-quarantine.test.js tests/batch1-compatibility.test.js

The new suite simulates ready/unready schemas using VM mocks, tests normal writes,
historical evidence binding and conflicts, follow/reaction/Reel notification writes,
transaction rollback, and disabled mixed mode. It does not establish PostgreSQL
syntax, constraints, role security, lock safety, data cleanliness or middleware
integration. Separately approved synthetic PostgreSQL regression must cover those,
plus Stories/Highlights, private access, moderation, copyright and deletion.
