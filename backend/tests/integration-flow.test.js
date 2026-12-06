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
        "REFUSING TO RUN: integration tests must use socialapp_test"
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
        "Content-Type": "application/json"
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

function expectStatus(result, status) {
    assert.equal(
        result.status,
        status,
        `Expected HTTP ${status}, received ${result.status}: ${
            JSON.stringify(result.body)
        }`
    );
}


before(async () => {
    const dbResult = await pool.query(
        "SELECT current_database() AS database"
    );

    assert.equal(
        dbResult.rows[0].database,
        "socialapp_test"
    );

    // This is intentionally destructive,
    // but ONLY inside socialapp_test.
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
    "register -> verify -> login -> post -> comment -> report",
    async () => {
        const unique =
            Date.now().toString(36) +
            crypto.randomBytes(3).toString("hex");

        const email =
            `integration_${unique}@basubasa.invalid`;

        const username =
            `test_${unique}`.slice(0, 30);

        const password =
            "IntegrationTest123!";

        // 1. Register
        const register = await api(
            "/api/auth/register",
            jsonOptions(
                "POST",
                {
                    accountType: "normal",
                    email,
                    password,
                    username,
                    displayName:
                        "Integration Test User"
                }
            )
        );

        expectStatus(register, 201);

        assert.equal(
            register.body?.success,
            true
        );

        assert.ok(
            register.body?.account?.id
        );

        const accountId =
            register.body.account.id;


        // 2. Verify email directly in test DB.
        const verified = await pool.query(
            `UPDATE accounts
             SET email_verified_at = NOW()
             WHERE id = $1
             RETURNING id`,
            [accountId]
        );

        assert.equal(
            verified.rowCount,
            1
        );


        // 3. Login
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

        assert.equal(
            login.body?.success,
            true
        );

        assert.ok(
            login.body?.accessToken
        );

        const token =
            login.body.accessToken;


        // 4. Create post
        const createPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Automated Basubasa integration test post."
                },
                token
            )
        );

        expectStatus(createPost, 201);

        assert.equal(
            createPost.body?.success,
            true
        );

        assert.ok(
            createPost.body?.post?.id
        );

        const postId =
            createPost.body.post.id;


        // 5. Create comment
        const createComment = await api(
            "/api/comments",
            jsonOptions(
                "POST",
                {
                    postId,
                    content:
                        "Automated Basubasa integration test comment."
                },
                token
            )
        );

        expectStatus(createComment, 201);

        assert.equal(
            createComment.body?.success,
            true
        );

        assert.ok(
            createComment.body?.comment?.id
        );

        const commentId =
            createComment.body.comment.id;


        // 6. Report the comment
        const createReport = await api(
            "/api/reports",
            jsonOptions(
                "POST",
                {
                    commentId,
                    reason: "spam",
                    details:
                        "Automated integration test report."
                },
                token
            )
        );

        expectStatus(createReport, 201);

        assert.equal(
            createReport.body?.success,
            true
        );

        assert.ok(
            createReport.body?.report?.id
        );

        assert.equal(
            createReport.body.report.commentId,
            commentId
        );

        assert.equal(
            createReport.body.report.status,
            "pending"
        );

        const reportId =
            createReport.body.report.id;


        // 7. Verify actual DB records.
        const postCheck = await pool.query(
            `SELECT id, account_id
             FROM posts
             WHERE id = $1`,
            [postId]
        );

        assert.equal(
            postCheck.rowCount,
            1
        );

        assert.equal(
            postCheck.rows[0].account_id,
            accountId
        );


        const commentCheck = await pool.query(
            `SELECT id, post_id, account_id
             FROM comments
             WHERE id = $1`,
            [commentId]
        );

        assert.equal(
            commentCheck.rowCount,
            1
        );

        assert.equal(
            commentCheck.rows[0].post_id,
            postId
        );

        assert.equal(
            commentCheck.rows[0].account_id,
            accountId
        );


        const reportCheck = await pool.query(
            `SELECT
                id,
                reporter_account_id,
                comment_id,
                status
             FROM reports
             WHERE id = $1`,
            [reportId]
        );

        assert.equal(
            reportCheck.rowCount,
            1
        );

        assert.equal(
            reportCheck.rows[0].reporter_account_id,
            accountId
        );

        assert.equal(
            reportCheck.rows[0].comment_id,
            commentId
        );

        assert.equal(
            reportCheck.rows[0].status,
            "pending"
        );
    }
);
