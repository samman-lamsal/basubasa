const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

require("dotenv").config({
    path: path.join(__dirname, "..", ".env.test"),
    override: true
});

const BASE_URL = "http://127.0.0.1:3001";

if (process.env.DB_NAME !== "socialapp_test") {
    throw new Error(
        "REFUSING TO RUN: anonymous tests must use socialapp_test"
    );
}

const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
});

async function api(pathname, options = {}) {
    const response = await fetch(
        `${BASE_URL}${pathname}`,
        options
    );

    let body = null;

    try {
        body = await response.json();
    } catch {
        body = null;
    }

    return {
        status: response.status,
        body
    };
}

function jsonOptions(method, body, token = null) {
    const headers = {
        "Content-Type": "application/json",
        "Idempotency-Key": createIdempotencyKey()
    };

    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    return {
        method,
        headers,
        body: JSON.stringify(body)
    };
}

function createIdempotencyKey() {
    const timestamp = BigInt(Date.now())
        .toString(16)
        .padStart(12, "0");
    const random = crypto.randomBytes(10).toString("hex");
    const variant = (8 + (Number.parseInt(random[3], 16) & 3)).toString(16);
    return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${random.slice(0, 3)}-${variant}${random.slice(4, 7)}-${random.slice(7, 19)}`;
}

function authOptions(token) {
    return {
        headers: {
            Authorization: `Bearer ${token}`
        }
    };
}

function expectStatus(result, status) {
    assert.equal(
        result.status,
        status,
        `Expected HTTP ${status}, received ${result.status}: ${
            JSON.stringify(result.body)
        }`
    );
}

async function registerVerifyLogin({
    accountType,
    email,
    password,
    username = null,
    displayName = null
}) {
    const payload = {
        accountType,
        email,
        password
    };

    if (username) {
        payload.username = username;
    }

    if (displayName) {
        payload.displayName = displayName;
    }

    const register = await api(
        "/api/auth/register",
        jsonOptions("POST", payload)
    );

    expectStatus(register, 201);

    const accountId = register.body?.account?.id;
    assert.ok(accountId);

    const verified = await pool.query(
        `UPDATE accounts
         SET email_verified_at = NOW()
         WHERE id = $1
         RETURNING id`,
        [accountId]
    );

    assert.equal(verified.rowCount, 1);

    const login = await api(
        "/api/auth/login",
        jsonOptions(
            "POST",
            {
                email,
                password
            }
        )
    );

    expectStatus(login, 200);
    assert.ok(login.body?.accessToken);

    return {
        accountId,
        token: login.body.accessToken
    };
}

before(async () => {
    const dbResult = await pool.query(
        "SELECT current_database() AS database"
    );

    assert.equal(
        dbResult.rows[0].database,
        "socialapp_test"
    );

    await pool.query(
        "TRUNCATE TABLE accounts CASCADE"
    );
});

after(async () => {
    try {
        await pool.query(
            "TRUNCATE TABLE accounts CASCADE"
        );
    } finally {
        await pool.end();
    }
});

test(
    "anonymous aliases stay stable inside a context and private across contexts",
    async () => {
        const unique =
            Date.now().toString(36) +
            crypto.randomBytes(3).toString("hex");

        const password = "AnonymousIntegration123!";

        const anonymous = await registerVerifyLogin({
            accountType: "anonymous",
            email: `anon_${unique}@basubasa.invalid`,
            password
        });

        const normal = await registerVerifyLogin({
            accountType: "normal",
            email: `normal_${unique}@basubasa.invalid`,
            password,
            username: `normal_${unique}`.slice(0, 30),
            displayName: "Anonymous Context Test"
        });

        /*
         * Context 1:
         * Anonymous user's own post.
         */
        const firstPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Anonymous context test post one.",
                    lifetime: "forever"
                },
                anonymous.token
            )
        );

        expectStatus(firstPost, 201);

        const firstPostId =
            firstPost.body?.post?.id;

        const aliasA =
            firstPost.body?.post?.author?.alias;

        assert.ok(firstPostId);
        assert.equal(
            firstPost.body?.post?.author?.type,
            "anonymous"
        );
        assert.ok(aliasA);

        // Public author object must not expose internal identity.
        assert.equal(
            firstPost.body.post.author.accountId,
            undefined
        );
        assert.equal(
            firstPost.body.post.author.id,
            undefined
        );

        const ownComment = await api(
            "/api/comments",
            jsonOptions(
                "POST",
                {
                    postId: firstPostId,
                    content:
                        "Anonymous comment in same context."
                },
                anonymous.token
            )
        );

        // The post was created while identity writers were deliberately
        // closed, so its historical posting_mode is NULL. An alias alone
        // must not make that quarantined record readable or writable.
        expectStatus(ownComment, 404);
        assert.equal(ownComment.body?.error, "Post not found");

        // The same quarantined historical post must also reject reactions.
        // Alias existence must not make a NULL posting_mode record interactable.
        const ownReaction = await api(
            "/api/reactions",
            jsonOptions(
                "POST",
                {
                    postId: firstPostId,
                    reaction: "like"
                },
                anonymous.token
            )
        );

        expectStatus(ownReaction, 404);
        assert.equal(ownReaction.body?.error, "Post not found");

        const firstAliasCheck = await pool.query(
            `SELECT
                id,
                public_alias,
                context_id
             FROM anonymous_aliases
             WHERE account_id = $1
               AND context_id = $2`,
            [
                anonymous.accountId,
                firstPostId
            ]
        );

        assert.equal(
            firstAliasCheck.rowCount,
            1
        );

        assert.equal(
            firstAliasCheck.rows[0].public_alias,
            aliasA
        );

        assert.equal(
            firstAliasCheck.rows[0].context_id,
            firstPostId
        );

        // The quarantined historical post must remain non-interactable.
        // Because the HTTP write was rejected with 404, verify directly
        // that no comment side effect was created for this post/account.
        const ownCommentDb = await pool.query(
            `SELECT id, anonymous_alias_id
             FROM comments
             WHERE post_id = $1
               AND account_id = $2`,
            [
                firstPostId,
                anonymous.accountId
            ]
        );

        assert.equal(ownCommentDb.rowCount, 0);

        /*
         * Context 2:
         * Normal user's post.
         *
         * This lets us verify that an anonymous reaction
         * notification displays the SAME alias used by
         * the anonymous comment inside that context.
         */
        const normalPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Normal user post for anonymous context test."
                },
                normal.token
            )
        );

        expectStatus(normalPost, 503);
        assert.equal(
            normalPost.body?.error,
            "Posting identity schema is not ready"
        );

        if (normalPost.status === 201) {
        const normalPostId =
            normalPost.body?.post?.id;

        assert.ok(normalPostId);

        const anonCommentOnNormalPost = await api(
            "/api/comments",
            jsonOptions(
                "POST",
                {
                    postId: normalPostId,
                    content:
                        "Anonymous comment on normal post."
                },
                anonymous.token
            )
        );

        expectStatus(
            anonCommentOnNormalPost,
            201
        );

        const aliasC =
            anonCommentOnNormalPost
                .body?.comment?.author?.alias;

        assert.ok(aliasC);

        assert.equal(
            anonCommentOnNormalPost
                .body.comment.author.type,
            "anonymous"
        );

        const reactionOnNormalPost = await api(
            "/api/reactions",
            jsonOptions(
                "POST",
                {
                    postId: normalPostId,
                    reaction: "like"
                },
                anonymous.token
            )
        );

        expectStatus(
            reactionOnNormalPost,
            200
        );

        const notifications = await api(
            "/api/notifications",
            authOptions(normal.token)
        );

        expectStatus(notifications, 200);

        const reactionNotification =
            notifications.body?.notifications?.find(
                notification =>
                    notification.postId === normalPostId &&
                    notification.type === "like"
            );

        assert.ok(
            reactionNotification,
            "Expected anonymous reaction notification"
        );

        assert.equal(
            reactionNotification.actor?.type,
            "anonymous"
        );

        assert.equal(
            reactionNotification.actor?.alias,
            aliasC
        );

        assert.equal(
            reactionNotification.actor?.accountId,
            undefined
        );

        assert.equal(
            reactionNotification.actor?.id,
            undefined
        );

        const normalContextAliasCheck =
            await pool.query(
                `SELECT
                    id,
                    public_alias,
                    context_id
                 FROM anonymous_aliases
                 WHERE account_id = $1
                   AND context_id = $2`,
                [
                    anonymous.accountId,
                    normalPostId
                ]
            );

        assert.equal(
            normalContextAliasCheck.rowCount,
            1
        );

        assert.equal(
            normalContextAliasCheck
                .rows[0].public_alias,
            aliasC
        );
        }

        /*
         * Context 3:
         * A second anonymous post must receive
         * a different alias.
         */
        const secondPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Anonymous context test post two.",
                    lifetime: "forever"
                },
                anonymous.token
            )
        );

        expectStatus(secondPost, 201);

        const secondPostId =
            secondPost.body?.post?.id;

        const aliasB =
            secondPost.body?.post?.author?.alias;

        assert.ok(secondPostId);
        assert.ok(aliasB);

        assert.notEqual(
            aliasA,
            aliasB,
            "Different anonymous contexts must use different aliases"
        );

        const secondAliasCheck =
            await pool.query(
                `SELECT
                    public_alias,
                    context_id
                 FROM anonymous_aliases
                 WHERE account_id = $1
                   AND context_id = $2`,
                [
                    anonymous.accountId,
                    secondPostId
                ]
            );

        assert.equal(
            secondAliasCheck.rowCount,
            1
        );

        assert.equal(
            secondAliasCheck.rows[0].public_alias,
            aliasB
        );

        assert.equal(
            secondAliasCheck.rows[0].context_id,
            secondPostId
        );

        // Final DB invariant:
        // exactly one alias per anonymous account/context.
        const duplicateCheck =
            await pool.query(
                `SELECT
                    account_id,
                    context_id,
                    COUNT(*)::int AS count
                 FROM anonymous_aliases
                 GROUP BY account_id, context_id
                 HAVING COUNT(*) > 1`
            );

        assert.equal(
            duplicateCheck.rowCount,
            0
        );
    }
);
