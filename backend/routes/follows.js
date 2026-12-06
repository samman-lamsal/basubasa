
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const express = require("express");
const postIdentity = require("../services/postIdentity");
const pool = require("../db");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const optionalAuth = require("../middleware/optionalAuth");
const privateFollowLists = require("../middleware/privateFollowLists");

const accountWriterTransaction = require("../services/accountWriterTransaction");
const router = express.Router();

function isUuid(value) {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    );
}


router.param(
    "accountId",
    (req, res, next, accountId) => {
        if (!isUuid(accountId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid accountId"
            });
        }

        next();
    }
);


async function publicNormalAccountExists(accountId) {
    const result = await pool.query(
        `SELECT 1
         FROM accounts
         WHERE id = $1
           AND account_type = 'normal'
           AND status = 'active'
         LIMIT 1`,
        [accountId]
    );

    return result.rowCount > 0;
}


// Follow normal accounts. Private accounts receive pending requests.
router.post("/:accountId", requireAuth, requireUnrestricted, async (req, res) => {
    const targetId = req.params.accountId;
    const userId = req.user.id;
    if (req.user.accountType !== "normal") {
        return res.status(403).json({ success: false, error: "Normal accounts only" });
    }
    if (userId === targetId) {
        return res.status(400).json({ success: false, error: "Cannot follow yourself" });
    }
    let rejection;
    const reject = (status, body) => {
        rejection = Object.assign(new Error(body.error), { status, body });
        throw rejection;
    };
    try {
        const payload = await accountWriterTransaction(pool, [userId, targetId], async client => {
        // Same deterministic locks as the blocking route.
        const target = await client.query(
            `SELECT np.is_private FROM accounts a
             JOIN normal_profiles np ON np.account_id = a.id
             WHERE a.id = $1 AND a.account_type = 'normal'
               AND a.status = 'active' AND a.deletion_requested_at IS NULL AND a.deactivated_at IS NULL`, [targetId]
        );
        if (!target.rowCount) {
            return reject(404, { success: false, error: "User not found" });
        }
        const blocked = await client.query(
            `SELECT 1 FROM blocks WHERE
              (blocker_account_id = $1 AND blocked_account_id = $2)
              OR (blocker_account_id = $2 AND blocked_account_id = $1)
              LIMIT 1`, [userId, targetId]
        );
        if (blocked.rowCount) {
            return reject(403, { success: false, error: "Cannot follow this account" });
        }
        const existing = await client.query(
            `SELECT 1 FROM follows WHERE follower_account_id = $1
             AND followed_account_id = $2`, [userId, targetId]
        );
        if (existing.rowCount) {
            return { success: true, following: true, requested: false };
        }
        if (target.rows[0].is_private) {
            await client.query(
                `INSERT INTO follow_requests (requester_account_id, target_account_id)
                 VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                [userId, targetId]
            );
            return { success: true, following: false, requested: true };
        }
        await client.query(
            `DELETE FROM follow_requests WHERE requester_account_id = $1
             AND target_account_id = $2`, [userId, targetId]
        );
        const added = await client.query(
            `INSERT INTO follows (follower_account_id, followed_account_id)
             VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING created_at`,
            [userId, targetId]
        );
        if (added.rowCount) {
            const identityWrite = postIdentity.identityInsert("notification", "normal");
            await client.query(
                `INSERT INTO notifications (recipient_account_id, actor_account_id, type${identityWrite.column})
                 VALUES ($1, $2, 'follow'${identityWrite.value})`, [targetId, userId]
            );
        }
        return { success: true, following: true, requested: false };
        }, { user: req.user, allowRestricted: false, accountType: 'normal' });
        return res.json(payload);
    } catch (error) {
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Follow/request error:", error);
        return res.status(500).json({ success: false, error: "Could not follow account" });
    }
});


// Unfollow or cancel a pending request.
router.delete("/:accountId", requireAuth, async (req, res) => {
    const targetId = req.params.accountId;
    const userId = req.user.id;
    let rejection;
    const reject = (status, body) => {
        rejection = Object.assign(new Error(body.error), { status, body });
        throw rejection;
    };
    try {
        const payload = await accountWriterTransaction(pool, [userId, targetId], async client => {
        const existing = await client.query(
            `DELETE FROM follows WHERE follower_account_id = $1
             AND followed_account_id = $2`, [userId, targetId]
        );
        const pending = await client.query(
            `DELETE FROM follow_requests WHERE requester_account_id = $1
             AND target_account_id = $2`, [userId, targetId]
        );
        return {
            success: true, following: false, requested: false,
            removed: existing.rowCount > 0 || pending.rowCount > 0
        };
        }, { user: req.user, allowRestricted: true, accountType: 'normal' });
        return res.json(payload);
    } catch (error) {
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Unfollow/cancel error:", error);
        return res.status(500).json({ success: false, error: "Could not unfollow" });
    }
});


// Get follower/following counts
router.get("/:accountId/counts", async (req, res) => {
    const { accountId } = req.params;

    try {
        if (!(await publicNormalAccountExists(accountId))) {
            return res.status(404).json({
                success: false,
                error: "User not found"
            });
        }

        const result = await pool.query(
            `SELECT
                (SELECT COUNT(*)::int
                 FROM follows
                 WHERE followed_account_id = $1) AS followers,

                (SELECT COUNT(*)::int
                 FROM follows
                 WHERE follower_account_id = $1) AS following`,
            [accountId]
        );

        return res.json({
            success: true,
            accountId,
            followers: result.rows[0].followers,
            following: result.rows[0].following
        });

    } catch (error) {
        logFailureSafely('api.route',"Follow counts error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load follow counts"
        });
    }
});


// Check whether logged-in user follows an account
router.get("/:accountId/status", requireAuth, async (req, res) => {
    const { accountId } = req.params;

    try {
        if (!(await publicNormalAccountExists(accountId))) {
            return res.status(404).json({
                success: false,
                error: "User not found"
            });
        }

        const result = await pool.query(
            `SELECT
                EXISTS (SELECT 1 FROM follows
                        WHERE follower_account_id = $1
                          AND followed_account_id = $2) AS following,
                EXISTS (SELECT 1 FROM follow_requests
                        WHERE requester_account_id = $1
                          AND target_account_id = $2) AS requested`,
            [req.user.id, accountId]
        );

        return res.json({
            success: true,
            following: result.rows[0].following,
            requested: result.rows[0].requested
        });

    } catch (error) {
        logFailureSafely('api.route',"Follow status error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not check follow status"
        });
    }
});
// Get followers of a normal account
// GET /api/follows/:accountId/followers
router.get("/:accountId/followers", optionalAuth, privateFollowLists, async (req, res) => {
    const { accountId } = req.params;
    const viewerId = req.user ? req.user.id : null;


    const requestedLimit = Number(req.query.limit || 20);

    const limit =
        Number.isInteger(requestedLimit) &&
        requestedLimit >= 1 &&
        requestedLimit <= 50
            ? requestedLimit
            : 20;

    const cursor = typeof req.query.cursor === "string"
        ? req.query.cursor
        : null;

    let cursorTime = null;
    let cursorId = null;

    if (cursor) {
        try {
            const decoded = JSON.parse(
                Buffer.from(cursor, "base64url").toString("utf8")
            );

            if (
                !decoded ||
                typeof decoded.t !== "string" ||
                typeof decoded.id !== "string" ||
                Number.isNaN(Date.parse(decoded.t))
            ) {
                throw new Error("Invalid cursor");
            }

            cursorTime = decoded.t;
            cursorId = decoded.id;
        } catch {
            return res.status(400).json({
                success: false,
                error: "Invalid pagination cursor"
            });
        }
    }
    try {
        if (!(await publicNormalAccountExists(accountId))) {
            return res.status(404).json({
                success: false,
                error: "User not found"
            });
        }

        const result = await pool.query(
            `SELECT
                np.account_id,
                np.username,
                np.display_name,
                np.bio,
                (
    SELECT np.avatar_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = np.avatar_media_id
      AND visibility_media.owner_account_id = np.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'avatar'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS avatar_url,

                f.created_at,
                to_char(
                    f.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_created_at,

                EXISTS (
                    SELECT 1
                    FROM follows vf
                    WHERE vf.follower_account_id = $2
                      AND vf.followed_account_id = np.account_id
                ) AS is_following

             FROM follows f

             JOIN normal_profiles np
                ON np.account_id = f.follower_account_id

             JOIN accounts a
                ON a.id = np.account_id

             WHERE f.followed_account_id = $1
               AND a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())

               AND (
                   $2::uuid IS NULL
                   OR NOT EXISTS (
                       SELECT 1
                       FROM blocks b
                       WHERE
                           (
                               b.blocker_account_id = $2
                               AND b.blocked_account_id = np.account_id
                           )
                           OR
                           (
                               b.blocker_account_id = np.account_id
                               AND b.blocked_account_id = $2
                           )
                   )
               )

             AND (
                  $3::timestamptz IS NULL
                  OR (f.created_at, f.follower_account_id) < ($3::timestamptz, $4::uuid)
              )

              ORDER BY f.created_at DESC, f.follower_account_id DESC
              LIMIT $5`,
             [
                 accountId,
                 viewerId,
                 cursorTime,
                 cursorId,
                 limit + 1
             ]
        );

        const hasMore = result.rows.length > limit;

        const pageRows = hasMore
            ? result.rows.slice(0, limit)
            : result.rows;

        const followers = pageRows.map(person => ({
            username: person.username,
            displayName: person.display_name,
            bio: person.bio,
            avatarUrl: person.avatar_url,
            isFollowing: person.is_following
        }));

        const lastRow =
            pageRows.length > 0
                ? pageRows[pageRows.length - 1]
                : null;

        const nextCursor =
            hasMore && lastRow
                ? Buffer.from(
                    JSON.stringify({
                        t: lastRow.cursor_created_at,
                        id: lastRow.account_id
                    })
                ).toString("base64url")
                : null;

        return res.json({
            success: true,
            followers,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Followers list error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load followers"
        });
    }
});
// Get accounts followed by a normal account
// GET /api/follows/:accountId/following
router.get("/:accountId/following", optionalAuth, privateFollowLists, async (req, res) => {
    const { accountId } = req.params;
    const viewerId = req.user ? req.user.id : null;


    const requestedLimit = Number(req.query.limit || 20);

    const limit =
        Number.isInteger(requestedLimit) &&
        requestedLimit >= 1 &&
        requestedLimit <= 50
            ? requestedLimit
            : 20;

    const cursor = typeof req.query.cursor === "string"
        ? req.query.cursor
        : null;

    let cursorTime = null;
    let cursorId = null;

    if (cursor) {
        try {
            const decoded = JSON.parse(
                Buffer.from(cursor, "base64url").toString("utf8")
            );

            if (
                !decoded ||
                typeof decoded.t !== "string" ||
                typeof decoded.id !== "string" ||
                Number.isNaN(Date.parse(decoded.t))
            ) {
                throw new Error("Invalid cursor");
            }

            cursorTime = decoded.t;
            cursorId = decoded.id;
        } catch {
            return res.status(400).json({
                success: false,
                error: "Invalid pagination cursor"
            });
        }
    }
    try {
        if (!(await publicNormalAccountExists(accountId))) {
            return res.status(404).json({
                success: false,
                error: "User not found"
            });
        }

        const result = await pool.query(
            `SELECT
                np.account_id,
                np.username,
                np.display_name,
                np.bio,
                (
    SELECT np.avatar_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = np.avatar_media_id
      AND visibility_media.owner_account_id = np.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'avatar'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS avatar_url,

                f.created_at,
                to_char(
                    f.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_created_at,

                EXISTS (
                    SELECT 1
                    FROM follows vf
                    WHERE vf.follower_account_id = $2
                      AND vf.followed_account_id = np.account_id
                ) AS is_following

             FROM follows f

             JOIN normal_profiles np
                ON np.account_id = f.followed_account_id

             JOIN accounts a
                ON a.id = np.account_id

             WHERE f.follower_account_id = $1
               AND a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())

               AND (
                   $2::uuid IS NULL
                   OR NOT EXISTS (
                       SELECT 1
                       FROM blocks b
                       WHERE
                           (
                               b.blocker_account_id = $2
                               AND b.blocked_account_id = np.account_id
                           )
                           OR
                           (
                               b.blocker_account_id = np.account_id
                               AND b.blocked_account_id = $2
                           )
                   )
               )

             AND (
                  $3::timestamptz IS NULL
                  OR (f.created_at, f.followed_account_id) < ($3::timestamptz, $4::uuid)
              )

              ORDER BY f.created_at DESC, f.followed_account_id DESC
              LIMIT $5`,
             [
                 accountId,
                 viewerId,
                 cursorTime,
                 cursorId,
                 limit + 1
             ]
        );

        const hasMore = result.rows.length > limit;

        const pageRows = hasMore
            ? result.rows.slice(0, limit)
            : result.rows;

        const following = pageRows.map(person => ({
            username: person.username,
            displayName: person.display_name,
            bio: person.bio,
            avatarUrl: person.avatar_url,
            isFollowing: person.is_following
        }));

        const lastRow =
            pageRows.length > 0
                ? pageRows[pageRows.length - 1]
                : null;

        const nextCursor =
            hasMore && lastRow
                ? Buffer.from(
                    JSON.stringify({
                        t: lastRow.cursor_created_at,
                        id: lastRow.account_id
                    })
                ).toString("base64url")
                : null;

        return res.json({
            success: true,
            following,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Following list error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load following"
        });
    }
});

// Incoming pending requests are private to the recipient.
router.get("/requests/incoming", requireAuth, async (req, res) => {
    if (req.user.accountType !== "normal") {
        return res.status(403).json({ success: false, error: "Normal accounts only" });
    }
    res.set("Cache-Control", "no-store");
    try {
        const result = await pool.query(
            `SELECT fr.requester_account_id AS account_id, fr.created_at,
                    np.username, np.display_name
             FROM follow_requests fr
             JOIN accounts a ON a.id = fr.requester_account_id
             JOIN normal_profiles np ON np.account_id = fr.requester_account_id
             WHERE fr.target_account_id = $1
               AND a.status = 'active'
               AND NOT EXISTS (SELECT 1 FROM blocks b WHERE
                    (b.blocker_account_id = $1 AND b.blocked_account_id = fr.requester_account_id)
                 OR (b.blocked_account_id = $1 AND b.blocker_account_id = fr.requester_account_id))
             ORDER BY fr.created_at DESC, fr.requester_account_id DESC LIMIT 101`,
            [req.user.id]
        );
        return res.json({ success: true,
            requests: result.rows.slice(0, 100).map(r => ({
                accountId: r.account_id, username: r.username,
                displayName: r.display_name, createdAt: r.created_at
            })), hasMore: result.rows.length > 100 });
    } catch (error) {
        logFailureSafely('api.route',"Incoming follow requests error:", error);
        return res.status(500).json({ success: false, error: "Could not load requests" });
    }
});

router.get("/requests/outgoing", requireAuth, async (req, res) => {
    if (req.user.accountType !== "normal") {
        return res.status(403).json({ success: false, error: "Normal accounts only" });
    }
    res.set("Cache-Control", "no-store");
    try {
        const result = await pool.query(
            `SELECT fr.target_account_id AS account_id, fr.created_at,
                    np.username, np.display_name
             FROM follow_requests fr
             JOIN accounts a ON a.id = fr.target_account_id
             JOIN normal_profiles np ON np.account_id = fr.target_account_id
             WHERE fr.requester_account_id = $1 AND a.status = 'active'
               AND NOT EXISTS (SELECT 1 FROM blocks b WHERE
                   (b.blocker_account_id = $1 AND b.blocked_account_id = fr.target_account_id)
                OR (b.blocked_account_id = $1 AND b.blocker_account_id = fr.target_account_id))
             ORDER BY fr.created_at DESC, fr.target_account_id DESC LIMIT 101`,
            [req.user.id]
        );
        return res.json({ success: true,
            requests: result.rows.slice(0, 100).map(r => ({
                accountId: r.account_id, username: r.username,
                displayName: r.display_name, createdAt: r.created_at
            })), hasMore: result.rows.length > 100 });
    } catch (error) {
        logFailureSafely('api.route',"Outgoing follow requests error:", error);
        return res.status(500).json({ success: false, error: "Could not load requests" });
    }
});

// The recipient approves a specific requester, not the other way around.
router.post("/requests/:requesterId/accept", requireAuth, requireUnrestricted, async (req, res) => {
    const requesterId = req.params.requesterId;
    if (!isUuid(requesterId) || req.user.accountType !== "normal" || requesterId === req.user.id) {
        return res.status(400).json({ success: false, error: "Invalid requester" });
    }
    let rejection;
    const reject = (status, body) => {
        rejection = Object.assign(new Error(body.error), { status, body });
        throw rejection;
    };
    try {
        const payload = await accountWriterTransaction(pool, [req.user.id, requesterId], async client => {
        const active = await client.query(
            `SELECT 1 FROM accounts WHERE id = $1 AND status = 'active'
             AND account_type = 'normal' AND deletion_requested_at IS NULL AND deactivated_at IS NULL`, [requesterId]
        );
        const pending = await client.query(
            `SELECT 1 FROM follow_requests WHERE requester_account_id = $1
             AND target_account_id = $2`, [requesterId, req.user.id]
        );
        const blocked = await client.query(
            `SELECT 1 FROM blocks WHERE
               (blocker_account_id = $1 AND blocked_account_id = $2)
               OR (blocker_account_id = $2 AND blocked_account_id = $1)
             LIMIT 1`, [requesterId, req.user.id]
        );
        if (!active.rowCount || !pending.rowCount || blocked.rowCount) {
            return reject(404, { success: false, error: "Follow request not found" });
        }
        const added = await client.query(
            `INSERT INTO follows (follower_account_id, followed_account_id)
             VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING created_at`,
            [requesterId, req.user.id]
        );
        await client.query(
            `DELETE FROM follow_requests WHERE requester_account_id = $1
             AND target_account_id = $2`, [requesterId, req.user.id]
        );
        if (added.rowCount) {
            const identityWrite = postIdentity.identityInsert("notification", "normal");
            await client.query(
                `INSERT INTO notifications (recipient_account_id, actor_account_id, type${identityWrite.column})
                 VALUES ($1, $2, 'follow'${identityWrite.value})`, [req.user.id, requesterId]
            );
        }
        return { success: true, following: true };
        }, { user: req.user, allowRestricted: false, accountType: 'normal' });
        return res.json(payload);
    } catch (error) {
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Accept follow request error:", error);
        return res.status(500).json({ success: false, error: "Could not accept request" });
    }
});

router.delete("/requests/:requesterId", requireAuth, async (req, res) => {
    if (!isUuid(req.params.requesterId) || req.user.accountType !== "normal") {
        return res.status(400).json({ success: false, error: "Invalid requester" });
    }
    let rejection;
    const reject = (status, body) => {
        rejection = Object.assign(new Error(body.error), { status, body });
        throw rejection;
    };
    try {
        const payload = await accountWriterTransaction(pool, [req.user.id, req.params.requesterId], async client => {
        const removed = await client.query(
            `DELETE FROM follow_requests WHERE requester_account_id = $1
             AND target_account_id = $2`, [req.params.requesterId, req.user.id]
        );
        return { success: true, removed: removed.rowCount > 0 };
        }, { user: req.user, allowRestricted: true, accountType: 'normal' });
        return res.json(payload);
    } catch (error) {
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Reject follow request error:", error);
        return res.status(500).json({ success: false, error: "Could not reject request" });
    }
});

module.exports = router;
