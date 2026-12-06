"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const dbPath = require.resolve("../db");
const authPath = require.resolve("../middleware/auth");

let queryHandler = async () => ({ rows: [] });
let queryCount = 0;

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
        query: async (...args) => {
            queryCount++;
            return queryHandler(...args);
        }
    }
};

require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,
    exports: (req, res, next) => next()
};

const router = require("../routes/accountSettings");

const layer = router.stack.find(
    item =>
        item.route?.path === "/sessions" &&
        item.route.methods.get
);

assert.ok(layer, "Session endpoint is missing");

assert.equal(
    layer.route.stack.length,
    2,
    "Session route must include authentication middleware"
);

const handler = layer.route.stack.at(-1).handle;

async function invoke(accountId) {
    const res = {
        statusCode: 200,
        headers: {},
        set(name, value) {
            this.headers[name.toLowerCase()] = value;
            return this;
        },
        status(value) {
            this.statusCode = value;
            return this;
        },
        json(value) {
            this.body = value;
            return this;
        }
    };

    const req = {
        user: accountId ? { id: accountId } : undefined
    };

    await handler(req, res);
    return res;
}

test("lists only the authenticated account's active sessions", async () => {
    queryCount = 0;

    const accountId =
        "11111111-1111-4111-8111-111111111111";

    queryHandler = async (sql, params) => {
        assert.match(sql, /FROM sessions/);
        assert.match(sql, /WHERE account_id = \$1/);
        assert.match(sql, /revoked_at IS NULL/);
        assert.match(sql, /expires_at > NOW\(\)/);
        assert.match(sql, /LIMIT 101/);

        assert.ok(!sql.includes("refresh_token_hash"));
        assert.deepEqual(params, [accountId]);

        return {
            rows: [{
                id: "22222222-2222-4222-8222-222222222222",
                created_at: new Date("2026-10-12T10:00:00Z"),
                expires_at: new Date("2026-10-19T10:00:00Z")
            }]
        };
    };

    const result = await invoke(accountId);

    assert.equal(result.statusCode, 200);
    assert.equal(result.body.success, true);
    assert.equal(result.body.sessions.length, 1);
    assert.equal(result.body.hasMore, false);
    assert.equal(result.headers["cache-control"], "no-store");

    assert.deepEqual(
        Object.keys(result.body.sessions[0]).sort(),
        ["createdAt", "expiresAt", "id"]
    );

    assert.equal(queryCount, 1);
});

test("rejects requests without an authenticated identity", async () => {
    queryCount = 0;

    const result = await invoke(null);

    assert.equal(result.statusCode, 401);
    assert.equal(result.body.success, false);
    assert.equal(queryCount, 0);
});

test("limits the number of returned sessions", async () => {
    const accountId =
        "33333333-3333-4333-8333-333333333333";

    queryHandler = async () => ({
        rows: Array.from({ length: 101 }, (_, i) => ({
            id: `session-${i}`,
            created_at: new Date("2026-10-12T10:00:00Z"),
            expires_at: new Date("2026-10-19T10:00:00Z")
        }))
    });

    const result = await invoke(accountId);

    assert.equal(result.statusCode, 200);
    assert.equal(result.body.sessions.length, 100);
    assert.equal(result.body.hasMore, true);
});

test("fails closed when the database query fails", async () => {
    queryHandler = async () => {
        throw new Error("SIMULATED_DATABASE_FAILURE");
    };

    const originalError = console.error;
    console.error = () => {};

    try {
        const result = await invoke(
            "44444444-4444-4444-8444-444444444444"
        );

        assert.equal(result.statusCode, 500);
        assert.equal(result.body.success, false);
        assert.ok(
            !JSON.stringify(result.body).includes(
                "SIMULATED_DATABASE_FAILURE"
            )
        );
    } finally {
        console.error = originalError;
    }
});
