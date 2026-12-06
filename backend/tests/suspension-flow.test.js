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
        "REFUSING TO RUN: suspension tests must use socialapp_test"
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

function jsonOptions(method, body = {}, token = null) {
    const headers = {
        "Content-Type": "application/json"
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

function expectStatus(result, expected) {
    assert.equal(
        result.status,
        expected,
        `Expected ${expected}, received ${result.status}: ${
            JSON.stringify(result.body)
        }`
    );
}

async function registerAccount(prefix) {
    const unique =
        Date.now().toString(36) +
        crypto.randomBytes(4).toString("hex");

    const email =
        `${prefix}_${unique}@basubasa.invalid`;

    const username =
        `${prefix}_${unique}`.slice(0, 30);

    const password =
        "SuspensionTest123!";

    const result = await api(
        "/api/auth/register",
        jsonOptions(
            "POST",
            {
                accountType: "normal",
                email,
                password,
                username,
                displayName: `${prefix} test`
            }
        )
    );

    expectStatus(result, 201);

    const accountId =
        result.body.account.id;

    await pool.query(
        `UPDATE accounts
         SET email_verified_at = NOW()
         WHERE id = $1`,
        [accountId]
    );

    return {
        accountId,
        email,
        password
    };
}

async function login(email, password) {
    return api(
        "/api/auth/login",
        jsonOptions(
            "POST",
            {
                email,
                password
            }
        )
    );
}

before(async () => {
    const result = await pool.query(
        "SELECT current_database() AS database"
    );

    assert.equal(
        result.rows[0].database,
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
    "temporary suspension blocks account and automatically expires",
    async () => {
        const admin =
            await registerAccount("suspadmin");

        const user =
            await registerAccount("suspuser");


        // Promote admin.
        await pool.query(
            `UPDATE accounts
             SET role = 'admin'
             WHERE id = $1`,
            [admin.accountId]
        );


        // Login admin and user.
        const adminLogin = await login(
            admin.email,
            admin.password
        );

        expectStatus(adminLogin, 200);

        const adminToken =
            adminLogin.body.accessToken;


        const userLogin = await login(
            user.email,
            user.password
        );

        expectStatus(userLogin, 200);

        const oldUserToken =
            userLogin.body.accessToken;


        // User creates post.
        const post = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Temporary suspension automated test post."
                },
                oldUserToken
            )
        );

        expectStatus(post, 503);
        assert.equal(
            post.body?.error,
            "Posting identity schema is not ready"
        );

        const fixturePost = await pool.query(
            `INSERT INTO posts
                (account_id, content, posting_mode)
             VALUES ($1, $2, 'normal')
             RETURNING id`,
            [user.accountId, "Moderation fixture post"]
        );

        assert.equal(fixturePost.rowCount, 1);
        const postId = fixturePost.rows[0].id;


        // Admin reports it.
        const report = await api(
            "/api/reports",
            jsonOptions(
                "POST",
                {
                    postId,
                    reason: "spam",
                    details:
                        "Automated suspension workflow test."
                },
                adminToken
            )
        );

        expectStatus(report, 201);

        const reportId =
            report.body.report.id;


        // Claim report.
        const claim = await api(
            `/api/moderation/reports/${reportId}/claim`,
            jsonOptions(
                "POST",
                {},
                adminToken
            )
        );

        expectStatus(claim, 200);


        // Suspend for one hour.
        const suspend = await api(
            `/api/moderation/reports/${reportId}/suspend-account`,
            jsonOptions(
                "POST",
                {
                    durationHours: 1,
                    note:
                        "Automated temporary suspension test."
                },
                adminToken
            )
        );

        expectStatus(suspend, 200);


        // Verify database state.
        const suspendedCheck = await pool.query(
            `SELECT
                status,
                suspended_until
             FROM accounts
             WHERE id = $1`,
            [user.accountId]
        );

        assert.equal(
            suspendedCheck.rows[0].status,
            "suspended"
        );

        assert.ok(
            suspendedCheck.rows[0].suspended_until
        );


        // Suspension invalidates the old session/token.
        // The previously issued token must be rejected with 401.
        const oldTokenRequest = await api(
            "/api/auth/me",
            {
                headers: {
                    Authorization:
                        `Bearer ${oldUserToken}`
                }
            }
        );

        expectStatus(oldTokenRequest, 401);

        assert.equal(
            oldTokenRequest.body?.error,
            "Invalid or revoked access token"
        );


        // Suspended user cannot login.
        const blockedLogin = await login(
            user.email,
            user.password
        );

        expectStatus(blockedLogin, 403);

        assert.equal(
            blockedLogin.body?.error,
            "Account is not authorized"
        );

        assert.equal(blockedLogin.body?.suspendedUntil, undefined);


        // Report must be resolved as suspension.
        const reportCheck = await pool.query(
            `SELECT status, action_taken
             FROM reports
             WHERE id = $1`,
            [reportId]
        );

        assert.equal(
            reportCheck.rows[0].status,
            "resolved"
        );

        assert.equal(
            reportCheck.rows[0].action_taken,
            "account_suspended"
        );


        // Simulate suspension expiry without waiting an hour.
        await pool.query(
            `UPDATE accounts
             SET suspended_until =
                 NOW() - INTERVAL '1 minute'
             WHERE id = $1`,
            [user.accountId]
        );


        // Once suspension expires, the old token must still
        // fail because suspension changed auth_version.
        const revokedOldToken = await api(
            "/api/auth/me",
            {
                headers: {
                    Authorization:
                        `Bearer ${oldUserToken}`
                }
            }
        );

        expectStatus(revokedOldToken, 401);


        // Login should now succeed with a fresh token.
        const restoredLogin = await login(
            user.email,
            user.password
        );

        expectStatus(restoredLogin, 200);

        assert.equal(
            restoredLogin.body?.account?.status,
            "active"
        );


        // Database should also be restored.
        const restoredCheck = await pool.query(
            `SELECT
                status,
                suspended_until
             FROM accounts
             WHERE id = $1`,
            [user.accountId]
        );

        assert.equal(
            restoredCheck.rows[0].status,
            "active"
        );

        assert.equal(
            restoredCheck.rows[0].suspended_until,
            null
        );


        // User can post again.
        const restoredPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Posting after suspension expiry works."
                },
                restoredLogin.body.accessToken
            )
        );

        expectStatus(restoredPost, 503);

        assert.equal(
            restoredPost.body?.error,
            "Posting identity schema is not ready"
        );


        // Verify audit trail.
        const audit = await pool.query(
            `SELECT action
             FROM moderation_actions
             WHERE target_account_id = $1
             ORDER BY created_at ASC`,
            [user.accountId]
        );

        const actions =
            audit.rows.map(row => row.action);

        assert.ok(
            actions.includes("report_claimed")
        );

        assert.ok(
            actions.includes("account_suspended")
        );
    }
);
