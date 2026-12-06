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
        "REFUSING TO RUN: auth session tests must use socialapp_test"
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

function authOptions(token) {
    return {
        headers: {
            Authorization: `Bearer ${token}`
        }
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

let email;
let password;

before(async () => {
    const db = await pool.query(
        "SELECT current_database() AS database"
    );

    assert.equal(
        db.rows[0].database,
        "socialapp_test"
    );

    await pool.query(
        "TRUNCATE TABLE accounts CASCADE"
    );

    const unique =
        Date.now().toString(36) +
        crypto.randomBytes(4).toString("hex");

    email =
        `session_${unique}@basubasa.invalid`;

    const username =
        `session_${unique}`.slice(0, 30);

    password =
        "SessionRotationTest123!";

    const registered = await api(
        "/api/auth/register",
        jsonOptions(
            "POST",
            {
                accountType: "normal",
                email,
                password,
                username,
                displayName:
                    "Session Rotation Test"
            }
        )
    );

    expectStatus(registered, 201);

    const accountId =
        registered.body.account.id;

    await pool.query(
        `UPDATE accounts
         SET email_verified_at = NOW()
         WHERE id = $1`,
        [accountId]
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
    "refresh tokens rotate and cannot be replayed",
    async () => {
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

        const refreshA =
            login.body.refreshToken;

        assert.ok(refreshA);
        assert.ok(login.body.accessToken);


        const firstRefresh = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken: refreshA
                }
            )
        );

        expectStatus(firstRefresh, 200);

        const refreshB =
            firstRefresh.body.refreshToken;

        assert.ok(refreshB);
        assert.ok(firstRefresh.body.accessToken);

        assert.notEqual(
            refreshA,
            refreshB
        );


        const replayA = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken: refreshA
                }
            )
        );

        expectStatus(replayA, 401);


        const secondRefresh = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken: refreshB
                }
            )
        );

        expectStatus(secondRefresh, 200);

        const refreshC =
            secondRefresh.body.refreshToken;

        assert.ok(refreshC);

        assert.notEqual(
            refreshB,
            refreshC
        );


        const replayB = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken: refreshB
                }
            )
        );

        expectStatus(replayB, 401);


        const me = await api(
            "/api/auth/me",
            authOptions(
                secondRefresh.body.accessToken
            )
        );

        expectStatus(me, 200);


        const logout = await api(
            "/api/auth/logout",
            jsonOptions(
                "POST",
                {
                    refreshToken: refreshC
                }
            )
        );

        expectStatus(logout, 200);


        const afterLogout = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken: refreshC
                }
            )
        );

        expectStatus(afterLogout, 401);
    }
);


test(
    "logout-all revokes every session and access token",
    async () => {
        const loginOne = await api(
            "/api/auth/login",
            jsonOptions(
                "POST",
                {
                    email,
                    password
                }
            )
        );

        expectStatus(loginOne, 200);


        const loginTwo = await api(
            "/api/auth/login",
            jsonOptions(
                "POST",
                {
                    email,
                    password
                }
            )
        );

        expectStatus(loginTwo, 200);


        const logoutAll = await api(
            "/api/auth/logout-all",
            jsonOptions(
                "POST",
                {},
                loginTwo.body.accessToken
            )
        );

        expectStatus(logoutAll, 200);

        assert.ok(
            logoutAll.body.sessionsRemoved >= 2
        );


        const refreshOne = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken:
                        loginOne.body.refreshToken
                }
            )
        );

        expectStatus(refreshOne, 401);


        const refreshTwo = await api(
            "/api/auth/refresh",
            jsonOptions(
                "POST",
                {
                    refreshToken:
                        loginTwo.body.refreshToken
                }
            )
        );

        expectStatus(refreshTwo, 401);


        const oldAccessOne = await api(
            "/api/auth/me",
            authOptions(
                loginOne.body.accessToken
            )
        );

        expectStatus(oldAccessOne, 401);


        const oldAccessTwo = await api(
            "/api/auth/me",
            authOptions(
                loginTwo.body.accessToken
            )
        );

        expectStatus(oldAccessTwo, 401);


        const sessions = await pool.query(`
            SELECT COUNT(*)::int AS count
            FROM sessions
        `);

        assert.equal(
            sessions.rows[0].count,
            0
        );
    }
);
