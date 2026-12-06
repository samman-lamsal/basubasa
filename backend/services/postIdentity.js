"use strict";

const { identityPolicy, IDENTITY_SCHEMA_READY, IDENTITY_WRITERS_READY } = require("./identitySchemaReadiness");
const policy = identityPolicy();

// Only for NEW authenticated actions, never historical-record classification.
// An anonymous owner continues using the existing conversation alias.
function freshActorMode(accountType, aliasId, anonymousOwner = false) {
    if (!["normal", "anonymous"].includes(accountType)) throw new Error("Unknown actor identity");
    if (accountType === "anonymous" || anonymousOwner) {
        if (!aliasId) throw new Error("Anonymous actor alias required");
        return "anonymous";
    }
    if (aliasId != null) throw new Error("Unexpected named actor alias");
    return "normal";
}

// Closed-schema SQL never names an uninstalled column. Modes and columns are
// allowlisted constants; no request string is interpolated into SQL.
function identityInsert(kind, mode) {
    const columns = { post: "posting_mode", comment: "author_mode", reelComment: "author_mode", notification: "actor_mode" };
    if (!Object.hasOwn(columns, kind) || !["normal", "anonymous"].includes(mode)) {
        throw new Error("Invalid identity write");
    }
    // Staging writer cutover may precede reader activation. Both switches are
    // deliberate source constants, never request/environment supplied values.
    // Legacy SQL remains unchanged while BOTH switches are false.
    return (IDENTITY_SCHEMA_READY || IDENTITY_WRITERS_READY)
        ? { column: `, ${columns[kind]}`, value: `, '${mode}'` }
        : { column: "", value: "" };
}

// Null is a quarantined record, not a database error. Callers must omit it.
// Missing alias/history is never evidence that a legacy record was normal.
function publicAuthor(row) {
    if (!row || (row.identity_mode != null && !["normal", "anonymous"].includes(row.identity_mode))) return null;
    if (row.identity_mode === "normal") {
        // A valid anonymous Comment alias can share this context with a normal
        // Post. Trust explicit, database-guarded mode only after readiness;
        // legacy/closed-schema rows remain quarantined as before.
        if (row.account_type !== "normal" || row.anonymous_alias_id != null ||
            (!IDENTITY_SCHEMA_READY && row.anonymous_context_exists === true)) return null;
        return { type: "normal",
            ...(row.username !== undefined ? { username: row.username } : {}),
            ...(row.display_name !== undefined ? { displayName: row.display_name } : {}),
            ...(row.author_avatar_url !== undefined ? { avatarUrl: row.author_avatar_url } : {}) };
    }
    if (row.identity_mode === "anonymous" || row.anonymous_alias_id != null || row.account_type === "anonymous" || row.anonymous_context_exists === true) {
        if (row.anonymous_alias_id == null ||
            typeof row.public_alias !== "string" ||
            row.public_alias.length !== 13 ||
            !/^anon_[0-9a-f]{8}$/.test(row.public_alias)) {
            return null;
        }
        return { type: "anonymous", alias: row.public_alias };
    }
    return null;
}

function identityResponseHeaders(req, res, next) {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.vary("Authorization");
    next();
}

// Fixed SQL aliases only; never interpolate request data here.
const readablePostIdentitySQL = policy.post;
const readableCommentIdentitySQL = policy.comment;
// Non-content notifications do not derive an anonymous post's identity.
// User-authored content notifications require a verified actor identity.
const readableNotificationIdentitySQL = `(n.actor_account_id IS NULL OR
    (n.post_id IS NULL AND n.reel_id IS NULL AND n.actor_anonymous_alias_id IS NULL
     AND ${IDENTITY_SCHEMA_READY ? "n.actor_mode = 'normal'" : "TRUE"}
     AND EXISTS (SELECT 1 FROM accounts actor WHERE actor.id=n.actor_account_id AND actor.account_type='normal'))
    OR (((n.post_id IS NOT NULL AND n.reel_id IS NULL) OR
         (n.post_id IS NULL AND n.reel_id IS NOT NULL)) AND ${policy.notification}))`;

// Post interactions disappear when the recipient can no longer view the post.
// System/moderation notifications intentionally retain their existing behavior.
const visibleNotificationSQL = `(
    n.post_id IS NULL OR n.type NOT IN ('like', 'dislike', 'comment', 'reply')
    OR EXISTS (
        SELECT 1 FROM posts notification_post
        JOIN accounts notification_owner ON notification_owner.id = notification_post.account_id
        LEFT JOIN normal_profiles notification_profile ON notification_profile.account_id = notification_post.account_id
        WHERE notification_post.id = n.post_id
          AND ${policy.post.replace(/\bp\./g, "notification_post.")}
          AND notification_post.deleted_at IS NULL
          AND (notification_post.expires_at IS NULL OR notification_post.expires_at > NOW())
          AND notification_owner.status = 'active'
          AND (notification_owner.suspended_until IS NULL OR notification_owner.suspended_until <= NOW())
          AND (COALESCE(notification_profile.is_private, FALSE) = FALSE
               OR notification_post.account_id = $1::uuid
               OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_account_id = $1::uuid
                          AND f.followed_account_id = notification_post.account_id))
          AND NOT EXISTS (SELECT 1 FROM blocks b
              WHERE (b.blocker_account_id = $1::uuid AND b.blocked_account_id = notification_post.account_id)
                 OR (b.blocked_account_id = $1::uuid AND b.blocker_account_id = notification_post.account_id))
          AND (n.comment_id IS NULL OR EXISTS (SELECT 1 FROM comments c
               WHERE c.id = n.comment_id AND c.post_id = n.post_id AND c.deleted_at IS NULL
                 AND ${readableCommentIdentitySQL}))
    )
)`;

module.exports = { publicAuthor, identityResponseHeaders, visibleNotificationSQL, readablePostIdentitySQL,
    readableCommentIdentitySQL, readableNotificationIdentitySQL, policy, IDENTITY_SCHEMA_READY,
    freshActorMode, identityInsert };
