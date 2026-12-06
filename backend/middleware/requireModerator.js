
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const pool = require("../db");

async function requireModerator(req, res, next) {
    try {
        if (!req.user || !req.user.id) {
            return res.status(401).json({
                success: false,
                error: "Authentication required"
            });
        }

        const result = await pool.query(
            `SELECT role, status
             FROM accounts
             WHERE id = $1`,
            [req.user.id]
        );

        if (result.rowCount === 0) {
            return res.status(401).json({
                success: false,
                error: "Account not found"
            });
        }

        const account = result.rows[0];

        if (account.status !== "active") {
            return res.status(403).json({
                success: false,
                error: "Account is not active"
            });
        }

        if (!["moderator", "admin"].includes(account.role)) {
            return res.status(403).json({
                success: false,
                error: "Moderator access required"
            });
        }

        req.moderator = {
            accountId: req.user.id,
            role: account.role
        };

        next();

    } catch (error) {
        logFailureSafely('api.middleware',"Moderator authorization error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not verify moderator access"
        });
    }
}

module.exports = requireModerator;
