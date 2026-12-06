"use strict";

// Deliberate source-level release fence, NOT an environment toggle. Changing
// this requires reviewed schema/constraint validation and reader/writer rollout.
// No migration, schema probe, database connection or activation happens here.
// services/identityTransition.js describes the required review evidence. It
// cannot set this fence. Installed definitions/roles and live verification are
// still missing; a future reviewed verifier must precede any activation change.
const IDENTITY_SCHEMA_READY = true;
// Writer-first activation is an independent, source-only, CLOSED staging gate.
// Do not set true before schema, guard and restricted-role verification.
const IDENTITY_WRITERS_READY = true;

function identityPolicy(schemaReady = IDENTITY_SCHEMA_READY) {
    function predicate(row, aliasColumn, ownerColumn, context, modeColumn) {
        const alias = `EXISTS (SELECT 1 FROM anonymous_aliases identity_alias
            WHERE identity_alias.id = ${row}.${aliasColumn}
              AND identity_alias.account_id = ${row}.${ownerColumn}
              AND identity_alias.context_id = ${context}
              AND length(identity_alias.public_alias) = 13
              AND identity_alias.public_alias ~ '^anon_[0-9a-f]{8}$')`;
        if (!schemaReady) return `(${alias})`;
        // An alias for this account/context can belong to an anonymous COMMENT
        // on a normal Post. Only the row's own immutable, explicitly classified
        // mode and row-linked alias decide the row's public identity. Historical
        // NULL modes remain invisible. This branch is gated behind schemaReady.
        return `(( ${row}.${modeColumn} = 'anonymous' AND ${alias}) OR
            (${row}.${modeColumn} = 'normal' AND ${row}.${aliasColumn} IS NULL
             AND EXISTS (SELECT 1 FROM accounts identity_owner
                WHERE identity_owner.id = ${row}.${ownerColumn} AND identity_owner.account_type = 'normal')
             AND EXISTS (SELECT 1 FROM normal_profiles identity_profile
                WHERE identity_profile.account_id = ${row}.${ownerColumn})))`;
    }
    // Reel comment reader fragments. Reader SQL joins accounts a, normal_profiles
    // np and anonymous_aliases aa against reel_comments rc. With the fence closed
    // this is exactly the legacy alias-only condition (no author_mode reference).
    const reelAliasJoined = `aa.account_id = rc.account_id
                       AND aa.context_id = rc.reel_id
                       AND length(aa.public_alias) = 13
                       AND aa.public_alias ~ '^anon_[0-9a-f]{8}$'`;
    return Object.freeze({
        schemaReady,
        reelCommentMode: schemaReady ? "rc.author_mode" : "NULL::text",
        reelCommentReader: schemaReady
            ? `((rc.author_mode = 'anonymous' AND ${reelAliasJoined})
                       OR (rc.author_mode = 'normal' AND rc.anonymous_alias_id IS NULL
                           AND a.account_type = 'normal' AND np.account_id IS NOT NULL))`
            : reelAliasJoined,
        // Row-level (EXISTS) form for parent checks; used only when schemaReady.
        reelComment: predicate("rc", "anonymous_alias_id", "account_id", "rc.reel_id", "author_mode"),
        postMode: schemaReady ? "p.posting_mode" : "NULL::text",
        commentMode: schemaReady ? "c.author_mode" : "NULL::text",
        notificationMode: schemaReady ? "n.actor_mode" : "NULL::text",
        post: predicate("p", "anonymous_alias_id", "account_id", "p.id", "posting_mode"),
        comment: predicate("c", "anonymous_alias_id", "account_id", "c.post_id", "author_mode"),
        notification: predicate("n", "actor_anonymous_alias_id", "actor_account_id", "COALESCE(n.post_id, n.reel_id)", "actor_mode"),
        normalPost: schemaReady ? `(p.posting_mode = 'normal' AND p.anonymous_alias_id IS NULL
            AND EXISTS (SELECT 1 FROM accounts normal_owner
                WHERE normal_owner.id=p.account_id AND normal_owner.account_type='normal')
            AND EXISTS (SELECT 1 FROM normal_profiles normal_profile
                WHERE normal_profile.account_id=p.account_id))` : "FALSE"
    });
}

module.exports = { IDENTITY_SCHEMA_READY, IDENTITY_WRITERS_READY, identityPolicy };
