
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const pool = require("../db");

async function requireAdmin(req, res, next) {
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

        if (account.role !== "admin") {
            return res.status(403).json({
                success: false,
                error: "Administrator access required"
            });
        }

        req.admin = {
            accountId: req.user.id,
            role: account.role
        };

        next();

    } catch (error) {
        logFailureSafely('api.middleware',"Admin authorization error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not verify administrator access"
        });
    }
}

module.exports = requireAdmin;
