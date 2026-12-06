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
        "REFUSING TO RUN: ban tests must use socialapp_test"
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
        "BanWorkflowTest123!";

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
    "admin bans and unbans reported account",
    async () => {
        const admin =
            await registerAccount("banadmin");

        const user =
            await registerAccount("banuser");


        // Promote admin.
        await pool.query(
            `UPDATE accounts
             SET role = 'admin'
             WHERE id = $1`,
            [admin.accountId]
        );


        // Login admin.
        const adminLogin = await login(
            admin.email,
            admin.password
        );

        expectStatus(adminLogin, 200);

        const adminToken =
            adminLogin.body.accessToken;


        // Login user.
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
                        "Permanent ban automated test post."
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


        // Admin reports user post.
        const report = await api(
            "/api/reports",
            jsonOptions(
                "POST",
                {
                    postId,
                    reason: "harassment",
                    details:
                        "Automated permanent ban workflow test."
                },
                adminToken
            )
        );

        expectStatus(report, 201);

        const reportId =
            report.body.report.id;


        // Admin claims report.
        const claim = await api(
            `/api/moderation/reports/${reportId}/claim`,
            jsonOptions(
                "POST",
                {},
                adminToken
            )
        );

        expectStatus(claim, 200);


        // Admin permanently bans account.
        const ban = await api(
            `/api/moderation/reports/${reportId}/ban-account`,
            jsonOptions(
                "POST",
                {
                    note:
                        "Automated permanent ban integration test."
                },
                adminToken
            )
        );

        expectStatus(ban, 200);


        // Database must show banned.
        const bannedCheck = await pool.query(
            `SELECT
                status,
                suspended_until
             FROM accounts
             WHERE id = $1`,
            [user.accountId]
        );

        assert.equal(
            bannedCheck.rows[0].status,
            "banned"
        );

        assert.equal(
            bannedCheck.rows[0].suspended_until,
            null
        );


        // Report must be resolved correctly.
        const reportCheck = await pool.query(
            `SELECT
                status,
                action_taken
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
            "account_banned"
        );


        // Ban revokes the old token; it must fail authentication.
        const bannedTokenRequest = await api(
            "/api/auth/me",
            {
                headers: {
                    Authorization:
                        `Bearer ${oldUserToken}`
                }
            }
        );

        expectStatus(bannedTokenRequest, 401);

        assert.equal(
            bannedTokenRequest.body?.error,
            "Invalid or revoked access token"
        );


        // Banned account cannot login.
        const bannedLogin = await login(
            user.email,
            user.password
        );

        expectStatus(bannedLogin, 403);

        assert.equal(
            bannedLogin.body?.error,
            "Account is not authorized"
        );


        // Admin unbans account.
        const unban = await api(
            `/api/moderation/accounts/${user.accountId}/unban`,
            jsonOptions(
                "POST",
                {
                    note:
                        "Automated unban integration test."
                },
                adminToken
            )
        );

        expectStatus(unban, 200);


        // Database returns to active.
        const activeCheck = await pool.query(
            `SELECT status
             FROM accounts
             WHERE id = $1`,
            [user.accountId]
        );

        assert.equal(
            activeCheck.rows[0].status,
            "active"
        );


        // Old token must remain revoked even after unban.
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


        // Fresh login succeeds.
        const restoredLogin = await login(
            user.email,
            user.password
        );

        expectStatus(restoredLogin, 200);

        assert.equal(
            restoredLogin.body?.account?.status,
            "active"
        );


        // User can post again.
        const restoredPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Posting works after account unban."
                },
                restoredLogin.body.accessToken
            )
        );

        expectStatus(restoredPost, 503);

        assert.equal(
            restoredPost.body?.error,
            "Posting identity schema is not ready"
        );


        // Audit history must contain full moderation trail.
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
            actions.includes("account_banned")
        );

        assert.ok(
            actions.includes("account_unbanned")
        );
    }
);
