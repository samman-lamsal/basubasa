const {
    test,
    before,
    beforeEach,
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

const BASE_URL =
    "http://127.0.0.1:3001";

if (process.env.DB_NAME !== "socialapp_test") {
    throw new Error(
        "REFUSING TO RUN: follow/block tests must use socialapp_test"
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
    } catch {}

    return {
        status: response.status,
        body
    };
}


function jsonOptions(
    method,
    body = {},
    token = null
) {
    const headers = {
        "Content-Type":
            "application/json",
        "Idempotency-Key": createIdempotencyKey()
    };

    if (token) {
        headers.Authorization =
            `Bearer ${token}`;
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
            Authorization:
                `Bearer ${token}`
        }
    };
}


function expectStatus(
    result,
    expected
) {
    assert.equal(
        result.status,
        expected,
        `Expected ${expected}, got ${result.status}: ${
            JSON.stringify(result.body)
        }`
    );
}


async function createAccount(
    accountType,
    prefix
) {
    const unique =
        Date.now().toString(36) +
        crypto.randomBytes(4)
            .toString("hex");

    const email =
        `${prefix}_${unique}@basubasa.invalid`;

    const password =
        "FollowBlockTest123!";

    const payload = {
        accountType,
        email,
        password
    };

    let username = null;

    if (accountType === "normal") {
        username =
            `${prefix}_${unique}`
                .toLowerCase()
                .replace(
                    /[^a-z0-9_]/g,
                    "_"
                )
                .slice(0, 30);

        payload.username = username;

        payload.displayName =
            `${prefix} test`;
    }

    const register =
        await api(
            "/api/auth/register",
            jsonOptions(
                "POST",
                payload
            )
        );

    expectStatus(
        register,
        201
    );

    const accountId =
        register.body
            ?.account
            ?.id;

    assert.ok(accountId);


    await pool.query(
        `UPDATE accounts
         SET email_verified_at = NOW()
         WHERE id = $1`,
        [accountId]
    );


    const login =
        await api(
            "/api/auth/login",
            jsonOptions(
                "POST",
                {
                    email,
                    password
                }
            )
        );

    expectStatus(
        login,
        200
    );

    assert.ok(
        login.body
            ?.accessToken
    );


    return {
        accountId,
        email,
        password,
        username,
        token:
            login.body.accessToken
    };
}


let userA;
let userB;
let userC;
let anonymousUser;


before(async () => {
    const db =
        await pool.query(
            "SELECT current_database() AS database"
        );

    assert.equal(
        db.rows[0].database,
        "socialapp_test"
    );

    await pool.query(
        "TRUNCATE TABLE accounts CASCADE"
    );

    userA =
        await createAccount(
            "normal",
            "followa"
        );

    userB =
        await createAccount(
            "normal",
            "followb"
        );

    userC =
        await createAccount(
            "normal",
            "followc"
        );

    anonymousUser =
        await createAccount(
            "anonymous",
            "followanon"
        );
});


beforeEach(async () => {
    await pool.query(
        "DELETE FROM blocks"
    );

    await pool.query(
        "DELETE FROM follows"
    );

    await pool.query(
        "DELETE FROM notifications"
    );

    await pool.query(
        "DELETE FROM posts"
    );

    await pool.query(
        `UPDATE accounts
         SET status = 'active'
         WHERE id = ANY($1::uuid[])`,
        [[
            userA.accountId,
            userB.accountId,
            userC.accountId,
            anonymousUser.accountId
        ]]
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
    "follow is idempotent and creates only one notification",
    async () => {
        const first =
            await api(
                `/api/follows/${userB.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            );

        expectStatus(first, 200);

        assert.equal(
            first.body?.following,
            true
        );


        const second =
            await api(
                `/api/follows/${userB.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            );

        expectStatus(second, 200);


        const followRows =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM follows
                 WHERE follower_account_id = $1
                   AND followed_account_id = $2`,
                [
                    userA.accountId,
                    userB.accountId
                ]
            );

        assert.equal(
            followRows.rows[0].count,
            1
        );


        const notifications =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM notifications
                 WHERE recipient_account_id = $1
                   AND actor_account_id = $2
                   AND type = 'follow'`,
                [
                    userB.accountId,
                    userA.accountId
                ]
            );

        assert.equal(
            notifications.rows[0].count,
            1
        );


        const counts =
            await api(
                `/api/follows/${userB.accountId}/counts`
            );

        expectStatus(counts, 200);

        assert.equal(
            counts.body?.followers,
            1
        );


        const status =
            await api(
                `/api/follows/${userB.accountId}/status`,
                authOptions(
                    userA.token
                )
            );

        expectStatus(status, 200);

        assert.equal(
            status.body?.following,
            true
        );


        const remove =
            await api(
                `/api/follows/${userB.accountId}`,
                {
                    method: "DELETE",
                    headers: {
                        Authorization:
                            `Bearer ${userA.token}`
                    }
                }
            );

        expectStatus(remove, 200);

        assert.equal(
            remove.body?.removed,
            true
        );


        const removeAgain =
            await api(
                `/api/follows/${userB.accountId}`,
                {
                    method: "DELETE",
                    headers: {
                        Authorization:
                            `Bearer ${userA.token}`
                    }
                }
            );

        expectStatus(
            removeAgain,
            200
        );

        assert.equal(
            removeAgain.body?.removed,
            false
        );
    }
);


test(
    "follow validation rejects malformed, missing, self and anonymous cases",
    async () => {
        const malformed =
            await api(
                "/api/follows/not-a-uuid",
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            );

        expectStatus(
            malformed,
            400
        );


        const selfFollow =
            await api(
                `/api/follows/${userA.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            );

        expectStatus(
            selfFollow,
            400
        );


        const anonymousFollow =
            await api(
                `/api/follows/${userB.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    anonymousUser.token
                )
            );

        expectStatus(
            anonymousFollow,
            403
        );


        const missingId =
            crypto.randomUUID();

        const missing =
            await api(
                `/api/follows/${missingId}/counts`
            );

        expectStatus(
            missing,
            404
        );
    }
);


test(
    "followers and following lists paginate correctly",
    async () => {
        expectStatus(
            await api(
                `/api/follows/${userB.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            ),
            200
        );

        await new Promise(
            resolve =>
                setTimeout(resolve, 10)
        );

        expectStatus(
            await api(
                `/api/follows/${userC.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            ),
            200
        );


        const followers =
            await api(
                `/api/follows/${userB.accountId}/followers`,
                authOptions(
                    userC.token
                )
            );

        expectStatus(
            followers,
            200
        );

        assert.equal(
            followers.body
                ?.followers
                ?.length,
            1
        );

        assert.equal(
            followers.body
                .followers[0]
                .username,
            userA.username
        );


        const pageOne =
            await api(
                `/api/follows/${userA.accountId}/following?limit=1`,
                authOptions(
                    userA.token
                )
            );

        expectStatus(
            pageOne,
            200
        );

        assert.equal(
            pageOne.body
                ?.following
                ?.length,
            1
        );

        assert.equal(
            pageOne.body
                ?.pagination
                ?.hasMore,
            true
        );

        assert.ok(
            pageOne.body
                ?.pagination
                ?.nextCursor
        );


        const pageTwo =
            await api(
                `/api/follows/${userA.accountId}/following?limit=1&cursor=${
                    encodeURIComponent(
                        pageOne.body
                            .pagination
                            .nextCursor
                    )
                }`,
                authOptions(
                    userA.token
                )
            );

        expectStatus(
            pageTwo,
            200
        );

        assert.equal(
            pageTwo.body
                ?.following
                ?.length,
            1
        );

        assert.notEqual(
            pageTwo.body
                .following[0]
                .username,
            pageOne.body
                .following[0]
                .username
        );
    }
);


test(
    "blocking removes follows in both directions and prevents refollow",
    async () => {
        expectStatus(
            await api(
                `/api/follows/${userB.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            ),
            200
        );

        expectStatus(
            await api(
                `/api/follows/${userA.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userB.token
                )
            ),
            200
        );


        const block =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            userB.accountId
                    },
                    userA.token
                )
            );

        expectStatus(
            block,
            200
        );

        assert.equal(
            block.body?.blocked,
            true
        );


        const relationships =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM follows
                 WHERE
                     (
                         follower_account_id = $1
                         AND followed_account_id = $2
                     )
                     OR
                     (
                         follower_account_id = $2
                         AND followed_account_id = $1
                     )`,
                [
                    userA.accountId,
                    userB.accountId
                ]
            );

        assert.equal(
            relationships.rows[0].count,
            0
        );


        const blockedRow =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM blocks
                 WHERE blocker_account_id = $1
                   AND blocked_account_id = $2`,
                [
                    userA.accountId,
                    userB.accountId
                ]
            );

        assert.equal(
            blockedRow.rows[0].count,
            1
        );


        expectStatus(
            await api(
                `/api/follows/${userB.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userA.token
                )
            ),
            403
        );


        expectStatus(
            await api(
                `/api/follows/${userA.accountId}`,
                jsonOptions(
                    "POST",
                    {},
                    userB.token
                )
            ),
            403
        );


        const duplicateBlock =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            userB.accountId
                    },
                    userA.token
                )
            );

        expectStatus(
            duplicateBlock,
            200
        );

        assert.equal(
            duplicateBlock.body
                ?.alreadyBlocked,
            true
        );
    }
);


test(
    "block validation prevents self-block and malformed references",
    async () => {
        const selfBlock =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            userA.accountId
                    },
                    userA.token
                )
            );

        expectStatus(
            selfBlock,
            400
        );


        const invalid =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            "not-a-uuid"
                    },
                    userA.token
                )
            );

        expectStatus(
            invalid,
            400
        );


        const invalidPost =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        postId:
                            "bad-post-id"
                    },
                    userA.token
                )
            );

        expectStatus(
            invalidPost,
            400
        );


        const multiple =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            userB.accountId,
                        postId:
                            crypto.randomUUID()
                    },
                    userA.token
                )
            );

        expectStatus(
            multiple,
            400
        );
    }
);


test(
    "anonymous internal account ID stays private and content references fail closed",
    async () => {
        const post =
            await api(
                "/api/posts",
                jsonOptions(
                    "POST",
                    {
                        content:
                            "Anonymous block reference test"
                    },
                    anonymousUser.token
                )
            );

        expectStatus(
            post,
            201
        );

        const postId =
            post.body?.post?.id;

        assert.ok(postId);


        const direct =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            anonymousUser.accountId
                    },
                    userA.token
                )
            );

        expectStatus(
            direct,
            404
        );


        const viaPost =
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        postId
                    },
                    userA.token
                )
            );

        expectStatus(
            viaPost,
            503
        );

        assert.equal(
            viaPost.body?.error,
            "Content-scoped blocking is unavailable"
        );


        /*
         * Content references must not resolve an
         * anonymous author into an account block.
         */
        const row =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM blocks
                 WHERE blocker_account_id = $1
                   AND blocked_account_id = $2`,
                [
                    userA.accountId,
                    anonymousUser.accountId
                ]
            );

        assert.equal(
            row.rows[0].count,
            0
        );


        const unblock =
            await api(
                "/api/blocks",
                jsonOptions(
                    "DELETE",
                    {
                        postId
                    },
                    userA.token
                )
            );

        expectStatus(
            unblock,
            503
        );

        assert.equal(
            unblock.body?.error,
            "Content-scoped blocking is unavailable"
        );
    }
);


test(
    "existing block can be removed after target becomes inactive",
    async () => {
        expectStatus(
            await api(
                "/api/blocks",
                jsonOptions(
                    "POST",
                    {
                        accountId:
                            userB.accountId
                    },
                    userA.token
                )
            ),
            200
        );


        await pool.query(
            `UPDATE accounts
             SET status = 'restricted'
             WHERE id = $1`,
            [userB.accountId]
        );


        const counts =
            await api(
                `/api/follows/${userB.accountId}/counts`
            );

        expectStatus(
            counts,
            404
        );


        const unblock =
            await api(
                "/api/blocks",
                jsonOptions(
                    "DELETE",
                    {
                        accountId:
                            userB.accountId
                    },
                    userA.token
                )
            );

        expectStatus(
            unblock,
            200
        );

        assert.equal(
            unblock.body?.removed,
            true
        );


        const remaining =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM blocks
                 WHERE blocker_account_id = $1
                   AND blocked_account_id = $2`,
                [
                    userA.accountId,
                    userB.accountId
                ]
            );

        assert.equal(
            remaining.rows[0].count,
            0
        );
    }
);


test(
    "concurrent follow and block can never leave both relationships",
    async () => {
        const locker =
            await pool.connect();

        try {
            await locker.query(
                "BEGIN"
            );

            /*
             * Hold the same account rows first so
             * both HTTP requests reach their lock
             * and wait. Then release them together.
             */
            await locker.query(
                `SELECT id
                 FROM accounts
                 WHERE id = ANY($1::uuid[])
                 ORDER BY id
                 FOR UPDATE`,
                [[
                    userA.accountId,
                    userB.accountId
                ]]
            );


            const followPromise =
                api(
                    `/api/follows/${userB.accountId}`,
                    jsonOptions(
                        "POST",
                        {},
                        userA.token
                    )
                );


            const blockPromise =
                api(
                    "/api/blocks",
                    jsonOptions(
                        "POST",
                        {
                            accountId:
                                userB.accountId
                        },
                        userA.token
                    )
                );


            await new Promise(
                resolve =>
                    setTimeout(
                        resolve,
                        200
                    )
            );


            await locker.query(
                "COMMIT"
            );


            const [
                follow,
                block
            ] =
                await Promise.all([
                    followPromise,
                    blockPromise
                ]);


            expectStatus(
                block,
                200
            );

            assert.ok(
                follow.status === 200 ||
                follow.status === 403,
                `Unexpected follow status ${
                    follow.status
                }: ${
                    JSON.stringify(
                        follow.body
                    )
                }`
            );


            const state =
                await pool.query(
                    `SELECT
                        (
                            SELECT COUNT(*)::int
                            FROM follows
                            WHERE follower_account_id = $1
                              AND followed_account_id = $2
                        ) AS follows,

                        (
                            SELECT COUNT(*)::int
                            FROM blocks
                            WHERE blocker_account_id = $1
                              AND blocked_account_id = $2
                        ) AS blocks`,
                    [
                        userA.accountId,
                        userB.accountId
                    ]
                );


            assert.equal(
                state.rows[0].blocks,
                1
            );

            assert.equal(
                state.rows[0].follows,
                0
            );

        } finally {
            await locker
                .query("ROLLBACK")
                .catch(() => {});

            locker.release();
        }
    }
);
