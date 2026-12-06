
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const { signedRead } = require('../services/readCapability');
const pool = require("../db");

async function requireUnrestricted(req, res, next) {
    try {
        if (!req.user || !req.user.id) {
            return res.status(401).json({
                success: false,
                error: "Authentication required"
            });
        }

        const state=await signedRead(pool,{user:req.user,operation:'account'});
        const result=state.outcome==='ok'?{rowCount:1,rows:[state.account]}:{rowCount:0,rows:[]};

        if (result.rowCount === 0) {
            return res.status(401).json({
                success: false,
                error: "Account not found"
            });
        }

        if (result.rows[0].status === "restricted") {
            return res.status(403).json({
                success: false,
                error: "Account is restricted"
            });
        }

        // Recheck status changes since requireAuth; only active accounts write.
        if (result.rows[0].status !== "active") {
            return res.status(403).json({ success: false, error: "Account is not active" });
        }

        next();

    } catch (error) {
        logFailureSafely('api.middleware',"Restriction authorization error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not verify account restriction"
        });
    }
}

module.exports = requireUnrestricted;
