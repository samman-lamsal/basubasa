
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const postIdentity = require("../services/postIdentity");
const express = require("express");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");

const requireAuth = require("../middleware/auth");

const router = express.Router();
const { visibleNotificationSQL } = require("../services/postIdentity");
const { visibleReelNotificationSQL } = require("../services/reelReadPolicy");
router.use(require("../services/postIdentity").identityResponseHeaders);


// Get notifications for the logged-in user
// GET /api/notifications
router.get("/", requireAuth, async (req, res) => {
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
        const result = await pool.query(
            `SELECT
                n.id,
                ${postIdentity.policy.notificationMode} AS identity_mode,
                n.type,
                n.post_id,
                n.reel_id,
                n.comment_id,
                n.is_read,
                n.created_at,
                to_char(
                    n.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_created_at,

                n.actor_account_id,
                n.actor_anonymous_alias_id AS anonymous_alias_id,
                EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                    WHERE history_alias.account_id = n.actor_account_id
                      AND history_alias.context_id = COALESCE(n.post_id, n.reel_id)) AS anonymous_context_exists,
                a.account_type,

                np.username,
                np.display_name,

                aa.public_alias

             FROM notifications n

             LEFT JOIN accounts a
                ON a.id = n.actor_account_id

             LEFT JOIN normal_profiles np
                ON np.account_id = n.actor_account_id

             LEFT JOIN anonymous_aliases aa
                ON aa.id = n.actor_anonymous_alias_id
               AND aa.account_id = n.actor_account_id
               AND aa.context_id = COALESCE(n.post_id, n.reel_id)

             WHERE n.recipient_account_id = $1
               AND ${visibleNotificationSQL}
               AND ${visibleReelNotificationSQL}
               AND ${postIdentity.readableNotificationIdentitySQL}

               AND (
                   n.actor_account_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1
                       FROM blocks b
                       WHERE
                           (
                               b.blocker_account_id = $1
                               AND b.blocked_account_id = n.actor_account_id
                           )
                           OR
                           (
                               b.blocker_account_id = n.actor_account_id
                               AND b.blocked_account_id = $1
                           )
                   )
               )

               AND (
                   $2::timestamptz IS NULL
                   OR (n.created_at, n.id) < ($2::timestamptz, $3::uuid)
               )

             ORDER BY n.created_at DESC, n.id DESC
             LIMIT $4`,
            [
                req.user.id,
                cursorTime,
                cursorId,
                limit + 1
            ]
        );

        const hasMore = result.rows.length > limit;

        const pageRows = hasMore
            ? result.rows.slice(0, limit)
            : result.rows;

        const notifications = pageRows.filter(notification => {
            if (!notification.actor_account_id) return true;
            if (!postIdentity.IDENTITY_SCHEMA_READY && !notification.post_id && !notification.reel_id && !notification.anonymous_alias_id) {
                notification = { ...notification, identity_mode: "normal" };
            }
            return postIdentity.publicAuthor(notification) !== null;
        }).map(notification => {
            let actor = null;

            if (notification.actor_account_id) {
                actor = postIdentity.publicAuthor(
                    !postIdentity.IDENTITY_SCHEMA_READY && !notification.post_id && !notification.reel_id && !notification.anonymous_alias_id
                        ? { ...notification, identity_mode: "normal" } : notification
                );
            }

            return {
                id: notification.id,
                type: notification.type,
                postId: notification.post_id,
                reelId: notification.reel_id,
                commentId: notification.comment_id,
                isRead: notification.is_read,
                createdAt: notification.created_at,
                actor
            };
        });

        const lastRow =
            pageRows.length > 0
                ? pageRows[pageRows.length - 1]
                : null;

        const nextCursor =
            hasMore && lastRow
                ? Buffer.from(
                    JSON.stringify({
                        t: lastRow.cursor_created_at,
                        id: lastRow.id
                    })
                ).toString("base64url")
                : null;

        return res.json({
            success: true,
            notifications,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Load notifications error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load notifications"
        });
    }
});


// Get unread notification count
// GET /api/notifications/unread-count
router.get("/unread-count", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT COUNT(*)::int AS unread
             FROM notifications n
             WHERE n.recipient_account_id = $1
               AND ${visibleNotificationSQL}
               AND ${visibleReelNotificationSQL}
               AND ${postIdentity.readableNotificationIdentitySQL}
               AND n.is_read = false
               AND (
                   n.actor_account_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1
                       FROM blocks b
                       WHERE
                           (
                               b.blocker_account_id = $1
                               AND b.blocked_account_id = n.actor_account_id
                           )
                           OR
                           (
                               b.blocker_account_id = n.actor_account_id
                               AND b.blocked_account_id = $1
                           )
                   )
               )`,
            [req.user.id]
        );

        return res.json({
            success: true,
            unread: result.rows[0].unread
        });

    } catch (error) {
        logFailureSafely('api.route',"Unread notifications error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load unread count"
        });
    }
});


// Mark one notification as read
// PATCH /api/notifications/:notificationId/read
router.patch("/:notificationId/read", requireAuth, async (req, res) => {
    const { notificationId } = req.params;

    try {
        const result = await accountWriterTransaction(pool, [req.user.id], client => client.query(
            `UPDATE notifications
             SET is_read = true
             WHERE id = $1
               AND recipient_account_id = $2
             RETURNING id`,
            [notificationId, req.user.id]
        ), { user: req.user, allowRestricted: true });

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Notification not found"
            });
        }

        return res.json({
            success: true,
            read: true
        });

    } catch (error) {
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Mark notification read error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not update notification"
        });
    }
});


// Mark every notification as read
// PATCH /api/notifications/read-all
router.patch("/read-all", requireAuth, async (req, res) => {
    try {
        const result = await accountWriterTransaction(pool, [req.user.id], client => client.query(
            `UPDATE notifications
             SET is_read = true
             WHERE recipient_account_id = $1
               AND is_read = false`,
            [req.user.id]
        ), { user: req.user, allowRestricted: true });

        return res.json({
            success: true,
            updated: result.rowCount
        });

    } catch (error) {
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Mark all notifications read error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not update notifications"
        });
    }
});

module.exports = router;
