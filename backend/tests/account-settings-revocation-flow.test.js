"use strict";

// BASUBASA_SESSION_REVOKE_E2E_V1
// Disposable WSL test database only. No production requests.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Pool } = require("pg");
const jwt = require("jsonwebtoken");

require("dotenv").config({
    path: path.join(__dirname, "..", ".env.test"),
    override: true
});

assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.DB_NAME, "socialapp_test");
assert.equal(process.env.DB_HOST, "/var/run/postgresql");
assert.equal(process.env.DB_USER, "samman");

const BASE = "http://127.0.0.1:3001";

const pool = new Pool({
    host: "/var/run/postgresql",
    user: "samman",
    database: "socialapp_test"
});

async function request(endpoint, method = "GET", body, token) {
    const headers = {};

    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
    }

    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    const response = await fetch(BASE + endpoint, {
        method,
        headers,
        ...(body === undefined
            ? {}
            : { body: JSON.stringify(body) })
    });

    let data = null;

    try {
        data = await response.json();
    } catch {}

    return {
        status: response.status,
        body: data
    };
}

function expectStatus(response, code) {
    assert.equal(
        response.status,
        code,
        `Unexpected HTTP status: ${response.status}`
    );
}

async function registerAndVerify(label) {
    const random = crypto.randomBytes(6).toString("hex");

    const username = `${label}${random}`;
    const email = `${username}@basubasa.invalid`;
    const password = "BasubasaSessionSecurity123!";

    const registration = await request(
        "/api/auth/register",
        "POST",
        {
            accountType: "normal",
            username,
            displayName: "Session Test Account",
            email,
            password
        }
    );

    expectStatus(registration, 201);

    const accountId = registration.body?.account?.id;

    assert.ok(accountId, "Registration must return account ID");

    const updated = await pool.query(
        `UPDATE accounts
         SET email_verified_at = NOW()
         WHERE id = $1`,
        [accountId]
    );

    assert.equal(updated.rowCount, 1);

    return { id: accountId, email, password };
}

async function login(user) {
    const result = await request(
        "/api/auth/login",
        "POST",
        {
            email: user.email,
            password: user.password
        }
    );

    expectStatus(result, 200);

    assert.ok(result.body?.accessToken);
    assert.ok(result.body?.refreshToken);

    const payload = jwt.verify(
        result.body.accessToken,
        process.env.JWT_ACCESS_SECRET
    );

    assert.equal(payload.sub, user.id);
    assert.ok(
        typeof payload.sessionId === "string",
        "Access token must contain session ID"
    );

    return {
        access: result.body.accessToken,
        refresh: result.body.refreshToken,
        sessionId: payload.sessionId
    };
}

test("session-bound login, revocation and compatibility", async () => {
    const currentDB = await pool.query(
        "SELECT current_database() AS name"
    );

    assert.equal(currentDB.rows[0].name, "socialapp_test");

    // Established disposable-suite convention.
    // Never execute against staging or production databases.
    await pool.query("TRUNCATE TABLE accounts CASCADE");

    try {
        const alice = await registerAndVerify("sessiona");
        const bob = await registerAndVerify("sessionb");

        const deviceOne = await login(alice);
        const deviceTwo = await login(alice);
        const bobDevice = await login(bob);

        assert.notEqual(
            deviceOne.sessionId,
            deviceTwo.sessionId
        );

        console.log("TWO-DEVICE LOGIN: PASSED");

        const anonymousList = await request(
            "/api/account-settings/sessions"
        );

        expectStatus(anonymousList, 401);

        const listed = await request(
            "/api/account-settings/sessions",
            "GET",
            undefined,
            deviceOne.access
        );

        expectStatus(listed, 200);

        assert.equal(listed.body.sessions.length, 2);

        const ids = listed.body.sessions.map(x => x.id);

        assert.ok(ids.includes(deviceOne.sessionId));
        assert.ok(ids.includes(deviceTwo.sessionId));

        assert.ok(
            !JSON.stringify(listed.body).includes(
                "refresh_token_hash"
            )
        );

        console.log("SESSION LIST PRIVACY: PASSED");

        const blockedCrossAccount = await request(
            `/api/account-settings/sessions/${deviceTwo.sessionId}`,
            "DELETE",
            undefined,
            bobDevice.access
        );

        expectStatus(blockedCrossAccount, 404);

        const stillActive = await request(
            "/api/auth/me",
            "GET",
            undefined,
            deviceTwo.access
        );

        expectStatus(stillActive, 200);

        console.log("CROSS-ACCOUNT REVOCATION: BLOCKED");

        const revoked = await request(
            `/api/account-settings/sessions/${deviceTwo.sessionId}`,
            "DELETE",
            undefined,
            deviceOne.access
        );

        expectStatus(revoked, 200);

        assert.equal(
            revoked.body.revokedSessionId,
            deviceTwo.sessionId
        );

        const rejectedAccess = await request(
            "/api/auth/me",
            "GET",
            undefined,
            deviceTwo.access
        );

        expectStatus(rejectedAccess, 401);

        const rejectedRefresh = await request(
            "/api/auth/refresh",
            "POST",
            { refreshToken: deviceTwo.refresh }
        );

        expectStatus(rejectedRefresh, 401);

        const remainingAccess = await request(
            "/api/auth/me",
            "GET",
            undefined,
            deviceOne.access
        );

        expectStatus(remainingAccess, 200);

        console.log("DEVICE-SPECIFIC LOGOUT: PASSED");

        const rotated = await request(
            "/api/auth/refresh",
            "POST",
            { refreshToken: deviceOne.refresh }
        );

        expectStatus(rotated, 200);

        const rotatedPayload = jwt.verify(
            rotated.body.accessToken,
            process.env.JWT_ACCESS_SECRET
        );

        assert.equal(
            rotatedPayload.sessionId,
            deviceOne.sessionId
        );

        const replayed = await request(
            "/api/auth/refresh",
            "POST",
            { refreshToken: deviceOne.refresh }
        );

        expectStatus(replayed, 401);

        console.log("REFRESH ROTATION: PASSED");

        const version = await pool.query(
            `SELECT auth_version
             FROM accounts
             WHERE id = $1`,
            [alice.id]
        );

        const legacyToken = jwt.sign(
            {
                sub: alice.id,
                accountType: "normal",
                authVersion: version.rows[0].auth_version
            },
            process.env.JWT_ACCESS_SECRET,
            { expiresIn: "2m" }
        );

        const legacyRequest = await request(
            "/api/auth/me",
            "GET",
            undefined,
            legacyToken
        );

        expectStatus(legacyRequest, 200);

        console.log("LEGACY TOKEN COMPATIBILITY: PASSED");

        const logoutAll = await request(
            "/api/auth/logout-all",
            "POST",
            {},
            rotated.body.accessToken
        );

        expectStatus(logoutAll, 200);

        const legacyAfterLogout = await request(
            "/api/auth/me",
            "GET",
            undefined,
            legacyToken
        );

        expectStatus(legacyAfterLogout, 401);

        const newAfterLogout = await request(
            "/api/auth/me",
            "GET",
            undefined,
            rotated.body.accessToken
        );

        expectStatus(newAfterLogout, 401);

        const bobStillActive = await request(
            "/api/auth/me",
            "GET",
            undefined,
            bobDevice.access
        );

        expectStatus(bobStillActive, 200);

        console.log("LOGOUT-ALL AND ACCOUNT ISOLATION: PASSED");
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
