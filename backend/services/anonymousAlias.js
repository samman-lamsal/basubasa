const crypto = require("crypto");

function generateAlias() {
    return "anon_" + crypto.randomBytes(4).toString("hex");
}

/*
 * Returns exactly one anonymous alias for an account inside a context.
 *
 * PostgreSQL guarantees:
 *   UNIQUE (account_id, context_id)
 *   UNIQUE (public_alias, context_id)
 *
 * Safe against concurrent requests for the same account/context.
 */
async function getOrCreateAnonymousAlias(client, accountId, contextId) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const publicAlias = generateAlias();

        try {
            const result = await client.query(
                `INSERT INTO anonymous_aliases
                    (account_id, public_alias, context_id)
                 VALUES ($1, $2, $3)

                 ON CONFLICT DO NOTHING

                 RETURNING id, public_alias`,
                [accountId, publicAlias, contextId]
            );

            const existing = result.rowCount ? result : await client.query(
                `SELECT id, public_alias FROM anonymous_aliases
                 WHERE account_id = $1 AND context_id = $2`,
                [accountId, contextId]
            );
            if (existing.rowCount) {
                if (existing.rowCount !== 1 || !existing.rows[0].id ||
                    typeof existing.rows[0].public_alias !== "string" ||
                    existing.rows[0].public_alias.length !== 13 ||
                    !/^anon_[0-9a-f]{8}$/.test(existing.rows[0].public_alias)) {
                    // Do not regenerate or reinterpret legacy identity. It must
                    // be reviewed against the sanitized schema without exposure.
                    throw new Error("ANONYMOUS_IDENTITY_UNAVAILABLE");
                }
                return {
                    id: existing.rows[0].id,
                    publicAlias: existing.rows[0].public_alias
                };
            }
        } catch (error) {
            // Unexpected database errors must abort the caller's transaction.
            // Expected uniqueness collisions use DO NOTHING and never poison it.
            throw error;
        }
    }

    throw new Error("ALIAS_GENERATION_FAILED");
}

module.exports = {
    getOrCreateAnonymousAlias
};
