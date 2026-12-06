
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const express = require("express");
const pool = require("../db");
const requireAuth = require("../middleware/auth");
const { requireProfileBlockRequest } = require("../services/contentBlockPolicy");

const accountWriterTransaction = require("../services/accountWriterTransaction");
const router = express.Router();


function isUuid(value) {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    );
}


// Only explicit normal-profile identifiers may enter the account block system.
async function resolveTargetAccount(client, body, { requireActive = true } = {}) {
    const request = require("../services/contentBlockPolicy").classifyBlockRequest(body);
    if (request.kind !== "profile") {
        return { error: "Content-scoped blocking is unavailable", status: 503 };
    }
    const result = await client.query(
        `SELECT id, account_type FROM accounts
         WHERE id = $1 AND account_type = 'normal'
           AND ($2::boolean = FALSE OR (status = 'active' AND deletion_requested_at IS NULL AND deactivated_at IS NULL))`,
        [request.id, requireActive]
    );
    if (!result.rowCount) return { error: "User not found", status: 404 };
    return { accountId: result.rows[0].id, accountType: result.rows[0].account_type };
}


/*
 * Block someone.
 *
 * Normal profile:
 * POST /api/blocks
 * {
 *   "accountId": "..."
 * }
 *
 * Content references are rejected uniformly until durable context-scoped
 * blocking and read enforcement are available. They never block an account:
 * {
 *   "postId": "..."
 * }
 *
 * Comment author:
 * {
 *   "commentId": "..."
 * }
 */
router.post("/", requireAuth, requireProfileBlockRequest, async (req, res) => {
    let rejection;
    const reject = (status, body) => {
        rejection = Object.assign(new Error(body.error), { status, body });
        throw rejection;
    };
    try {
        const payload = await accountWriterTransaction(pool, [req.user.id, req.body.accountId], async client => {

        const target = await resolveTargetAccount(client, req.body);

        if (target.error) {
            return reject(target.status || 400, {
                success: false,
                error: target.error
            });
        }

        if (target.accountId === req.user.id) {
            return reject(400, {
                success: false,
                error: "You cannot block yourself"
            });
        }

        /*
         * Follow and block operations lock
         * the same pair of account rows in
         * deterministic UUID order.
         *
         * This prevents a concurrent follow
         * request from surviving a block.
         */

        const blockResult = await client.query(
            `INSERT INTO blocks
                (blocker_account_id, blocked_account_id)
             VALUES ($1, $2)
             ON CONFLICT DO NOTHING
             RETURNING created_at`,
            [req.user.id, target.accountId]
        );

        // Blocking also breaks any existing follow relationship
        // in either direction.
        await client.query(
            `DELETE FROM follows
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
            [req.user.id, target.accountId]
        );

        // Blocking also cancels pending requests in both directions.
        await client.query(
            `DELETE FROM follow_requests WHERE
              (requester_account_id = $1 AND target_account_id = $2)
              OR (requester_account_id = $2 AND target_account_id = $1)`,
            [req.user.id, target.accountId]
        );

        return {
            success: true,
            blocked: true,
            alreadyBlocked: blockResult.rowCount === 0
        };

        }, { user: req.user, allowRestricted: true });
        return res.json(payload);
    } catch (error) {
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});

        logFailureSafely('api.route',"Block user error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not block user"
        });
    }
});


/*
 * Unblock someone.
 *
 * Use the same kind of reference:
 *
 * DELETE /api/blocks
 * {
 *   "accountId": "..."
 * }
 *
 * Content references do not unblock any account and currently return 503.
 */
router.delete("/", requireAuth, requireProfileBlockRequest, async (req, res) => {
    let rejection;
    const reject = (status, body) => {
        rejection = Object.assign(new Error(body.error), { status, body });
        throw rejection;
    };
    try {
        const payload = await accountWriterTransaction(pool, [req.user.id, req.body.accountId], async client => {
        const target = await resolveTargetAccount(
            client,
            req.body,
            {
                requireActive: false
            }
        );

        if (target.error) {
            return reject(target.status || 400, {
                success: false,
                error: target.error
            });
        }
        const result = await client.query(
            `DELETE FROM blocks
             WHERE blocker_account_id = $1
               AND blocked_account_id = $2`,
            [req.user.id, target.accountId]
        );

        return {
            success: true,
            blocked: false,
            removed: result.rowCount > 0
        };

        }, { user: req.user, allowRestricted: true });
        return res.json(payload);
    } catch (error) {
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Unblock user error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not unblock user"
        });
    }
});

module.exports = router;
