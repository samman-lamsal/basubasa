const test = require("node:test");
const assert = require("node:assert/strict");

const BASE_URL =
    process.env.TEST_BASE_URL ||
    "https://basubasa.com";

async function request(path, options = {}) {
    const response = await fetch(
        `${BASE_URL}${path}`,
        options
    );

    let body = null;

    try {
        body = await response.json();
    } catch {
        // Some unexpected responses may not contain JSON.
    }

    return {
        status: response.status,
        body,
        headers: response.headers
    };
}


test("GET /api/health is healthy", async () => {
    const result = await request("/api/health");

    assert.equal(result.status, 200);
    assert.ok(result.body);
});


test("unknown API route returns JSON 404", async () => {
    const result = await request(
        "/api/__automated_test_missing__"
    );

    assert.equal(result.status, 404);
    assert.equal(result.body?.success, false);
});


test("GET /api/auth/me requires authentication", async () => {
    const result = await request("/api/auth/me");

    assert.equal(result.status, 401);
    assert.equal(result.body?.success, false);
});


test("moderation report queue requires authentication", async () => {
    const result = await request(
        "/api/moderation/reports"
    );

    assert.equal(result.status, 401);
    assert.equal(result.body?.success, false);
});


test("moderation history requires authentication", async () => {
    const result = await request(
        "/api/moderation/actions"
    );

    assert.equal(result.status, 401);
    assert.equal(result.body?.success, false);
});


test("creating a report requires authentication", async () => {
    const result = await request(
        "/api/reports",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                postId:
                    "00000000-0000-4000-8000-000000000000",
                reason: "spam"
            })
        }
    );

    assert.equal(result.status, 401);
    assert.equal(result.body?.success, false);
});


test("invalid login credentials are rejected", async () => {
    const result = await request(
        "/api/auth/login",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                email:
                    "automated-test-does-not-exist@basubasa.invalid",
                password:
                    "ThisIsNotARealPassword123!"
            })
        }
    );

    assert.equal(result.status, 401);
    assert.equal(result.body?.success, false);
});


test("invalid bearer token is rejected", async () => {
    const result = await request(
        "/api/auth/me",
        {
            headers: {
                Authorization:
                    "Bearer definitely-not-a-valid-jwt"
            }
        }
    );

    assert.equal(result.status, 401);
    assert.equal(result.body?.success, false);
});
