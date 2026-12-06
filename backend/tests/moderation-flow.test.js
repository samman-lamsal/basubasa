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
        "REFUSING TO RUN: moderation tests must use socialapp_test"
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
        "ModerationTest123!";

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
    assert.equal(result.body?.success, true);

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
        password,
        username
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
    "admin restricts and unrestricts reported account",
    async () => {
        // Create test admin and user.
        const admin =
            await registerAccount("modadmin");

        const user =
            await registerAccount("moduser");


        // Promote test admin directly inside test DB.
        const promote = await pool.query(
            `UPDATE accounts
             SET role = 'admin'
             WHERE id = $1
             RETURNING role`,
            [admin.accountId]
        );

        assert.equal(
            promote.rows[0].role,
            "admin"
        );


        // Login both accounts.
        const adminLogin = await login(
            admin.email,
            admin.password
        );

        expectStatus(adminLogin, 200);
        assert.ok(adminLogin.body?.accessToken);

        const adminToken =
            adminLogin.body.accessToken;


        const userLogin = await login(
            user.email,
            user.password
        );

        expectStatus(userLogin, 200);
        assert.ok(userLogin.body?.accessToken);

        const originalUserToken =
            userLogin.body.accessToken;


        // User creates content.
        const post = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Moderation integration test post."
                },
                originalUserToken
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
        assert.ok(postId);


        // Admin reports user's post.
        const report = await api(
            "/api/reports",
            jsonOptions(
                "POST",
                {
                    postId,
                    reason: "spam",
                    details:
                        "Automated restriction workflow test."
                },
                adminToken
            )
        );

        expectStatus(report, 201);

        const reportId =
            report.body?.report?.id;

        assert.ok(reportId);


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


        // Admin restricts target account.
        const restrict = await api(
            `/api/moderation/reports/${reportId}/restrict-account`,
            jsonOptions(
                "POST",
                {
                    note:
                        "Automated restriction integration test."
                },
                adminToken
            )
        );

        expectStatus(restrict, 200);


        // Confirm account restriction in database.
        const restrictedCheck = await pool.query(
            `SELECT status
             FROM accounts
             WHERE id = $1`,
            [user.accountId]
        );

        assert.equal(
            restrictedCheck.rows[0].status,
            "restricted"
        );


        // Report should now be resolved.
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
            "account_restricted"
        );


        // Old token should have been revoked
        // because auth_version changed.
        const oldTokenPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "This must not be created."
                },
                originalUserToken
            )
        );

        assert.equal(
            oldTokenPost.status,
            401
        );


        // Restricted account is still allowed to login.
        const restrictedLogin = await login(
            user.email,
            user.password
        );

        expectStatus(restrictedLogin, 200);

        assert.equal(
            restrictedLogin.body?.account?.status,
            "restricted"
        );

        const restrictedToken =
            restrictedLogin.body.accessToken;


        // But restricted account cannot create public content.
        const blockedPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Restricted users must not post."
                },
                restrictedToken
            )
        );

        expectStatus(blockedPost, 403);

        assert.equal(
            blockedPost.body?.error,
            "Account is restricted"
        );


        // Admin removes restriction.
        const unrestrict = await api(
            `/api/moderation/accounts/${user.accountId}/unrestrict`,
            jsonOptions(
                "POST",
                {
                    note:
                        "Automated unrestrict integration test."
                },
                adminToken
            )
        );

        expectStatus(unrestrict, 200);


        // Confirm restored status.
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


        // Fresh login should now show active.
        const activeLogin = await login(
            user.email,
            user.password
        );

        expectStatus(activeLogin, 200);

        assert.equal(
            activeLogin.body?.account?.status,
            "active"
        );


        // User is active again, but posting remains identity-gated.
        const restoredPost = await api(
            "/api/posts",
            jsonOptions(
                "POST",
                {
                    content:
                        "Posting works after unrestrict."
                },
                activeLogin.body.accessToken
            )
        );

        expectStatus(restoredPost, 503);

        assert.equal(
            restoredPost.body?.error,
            "Posting identity schema is not ready"
        );


        // Audit trail must contain both actions.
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
            actions.includes("account_restricted")
        );

        assert.ok(
            actions.includes("account_unrestricted")
        );
    }
);
