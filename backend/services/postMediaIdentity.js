"use strict";

// Called within the post write transaction, before attaching media. Serializing
// on the asset prevents simultaneous normal/anonymous post attachments from
// publishing the same identifier under different public identities.
async function assertPostMediaIdentity(client, mediaId, postId, anonymous, accountId) {
    const owned = await client.query(
        "SELECT id FROM media_assets WHERE id = $1 AND owner_account_id = $2 FOR UPDATE", [mediaId, accountId]
    );
    if (!owned.rowCount) {
        const error = new Error("Media unavailable");
        error.code = "POST_MEDIA_UNAVAILABLE";
        throw error;
    }
    const conflict = await client.query(
        `SELECT 1 FROM posts p
         WHERE p.media_id = $1 AND p.id <> $2
           AND ($3::boolean OR p.anonymous_alias_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                    WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id)
                OR EXISTS (SELECT 1 FROM accounts owner
                    WHERE owner.id = p.account_id AND owner.account_type = 'anonymous'))
         LIMIT 1`, [mediaId, postId, anonymous]
    );
    if (conflict.rowCount) {
        const error = new Error("Use a fresh upload for this post identity");
        error.code = "POST_MEDIA_IDENTITY_CONFLICT";
        throw error;
    }
}

module.exports = { assertPostMediaIdentity };
