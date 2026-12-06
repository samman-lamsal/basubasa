"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');


const express = require("express");
const pool = require("../db");
const requireAuth = require("../middleware/auth");

const accountWriterTransaction = require("../services/accountWriterTransaction");
const { signedRead } = require("../services/readCapability");
const router = express.Router();
const sessionHandlers = require("../services/sessionHandlers");
const sessionBound = require("../middleware/requireSessionBoundMutation");
const agePolicy = require("../services/agePolicy");

router.get("/sessions", requireAuth, sessionBound, sessionHandlers.list);
router.delete("/sessions/:sessionId", requireAuth, sessionBound, sessionHandlers.revoke);

// Enable only after private media and Nginx authorization review. Default off.
// WSL integration tests explicitly opt in with BASUBASA_PRIVATE_ACCOUNTS_ENABLED=1.
const privateModeAvailable = process.env.BASUBASA_PRIVATE_ACCOUNTS_ENABLED === "1";

router.get("/privacy", requireAuth, async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (req.user.accountType !== "normal") {
        return res.status(403).json({success:false,error:"Normal accounts only"});
    }
    try {
        const result = await pool.query(
            `SELECT is_private FROM normal_profiles WHERE account_id=$1`, [req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({success:false,error:"Profile not found"});
        return res.json({success:true,isPrivate:result.rows[0].is_private,
            privateModeAvailable});
    } catch (error) {
        logFailureSafely('api.route',"Privacy settings error:",error);
        return res.status(500).json({success:false,error:"Could not load privacy settings"});
    }
});

router.patch("/privacy", requireAuth, sessionBound, async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (req.user.accountType !== "normal") {
        return res.status(403).json({success:false,error:"Normal accounts only"});
    }
    const desired = req.body?.isPrivate;
    if (typeof desired !== "boolean") {
        return res.status(400).json({success:false,error:"isPrivate must be a boolean"});
    }
    if (desired && !privateModeAvailable) {
        return res.status(409).json({success:false,
            error:"Private accounts are not enabled for this deployment"});
    }
    try {
        const outcome = await accountWriterTransaction(pool, [req.user.id], async client => {
        // Serialize mode transitions with follow/block changes. Both operations
        // lock the target account row before consulting is_private.
        const account = await client.query(`SELECT id FROM accounts
            WHERE id=$1 AND auth_version=$2 AND account_type='normal'
              AND status IN ('active','restricted') AND email_verified_at IS NOT NULL
              AND deletion_requested_at IS NULL AND deactivated_at IS NULL
            FOR UPDATE`,[req.user.id,req.user.authVersion]);
        const denied = () => Object.assign(new Error('Session no longer authorized'), {status:401});
        if (account.rowCount !== 1) throw denied();
        const session = await client.query(`SELECT id FROM public.basubasa_lock_session_for_share($1::uuid,$2::uuid)`,
            [req.user.sessionId,req.user.id]);
        if (session.rowCount !== 1 || (await signedRead(client,{user:req.user,operation:'account'})).outcome !== 'ok') throw denied();
        const changed = await client.query(
            `UPDATE normal_profiles SET is_private=$2
             WHERE account_id=$1 RETURNING is_private`,[req.user.id,desired]
        );
        if (!changed.rowCount) {
            throw Object.assign(new Error('Profile not found'), {status:404});
        }
        // Switching to public must never silently approve outstanding requests.
        // Explicitly clear them instead; the requester can follow a public profile anew.
        let canceledRequests=0;
        if (!desired) {
            const removed=await client.query(
                `DELETE FROM follow_requests WHERE target_account_id=$1`,[req.user.id]
            );
            canceledRequests=removed.rowCount;
        }
        if ((await signedRead(client,{user:req.user,operation:'account'})).outcome !== 'ok') throw denied();
        return {isPrivate:changed.rows[0].is_private,
            privateModeAvailable,canceledRequests};
        });
        return res.json({success:true,...outcome});
    } catch (error) {
        if ([401,404].includes(error.status)) return res.status(error.status).json({success:false,error:error.message});
        logFailureSafely('api.route',"Privacy update error:",error);
        return res.status(500).json({success:false,error:"Could not update privacy settings"});
    }
});

router.get("/age", requireAuth, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
        const result = await pool.query(
            `SELECT date_of_birth::text, is_minor, age_verified_at,
             age_verified_dob::text, age_verification_method FROM public.accounts WHERE id=$1`,
            [req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, error: "Account not found" });
        const row = result.rows[0];
        return res.json({
            success: true,
            hasDeclaredDob: !!row.date_of_birth,
            dateOfBirth: row.date_of_birth,
            isMinor: row.is_minor === true,
            isAgeVerified: agePolicy.ageState(row).verified
        });
    } catch (error) {
        logFailureSafely('api.route', "Age settings query error:", error);
        return res.status(500).json({ success: false, error: "Could not load age settings" });
    }
});

router.patch("/age", requireAuth, sessionBound, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const { dateOfBirth } = req.body || {};
    if (!dateOfBirth || typeof dateOfBirth !== "string") {
        return res.status(400).json({ success: false, error: "dateOfBirth is required as YYYY-MM-DD" });
    }
    if (!agePolicy.calendarDate(dateOfBirth)) {
        return res.status(400).json({success:false,error:"Invalid date format"});
    }
    try {
        const result=await agePolicy.updateDeclaredDob(pool,req.user,dateOfBirth);
        return res.json({success:true,...result});
    } catch (error) {
        if ([400,401,409].includes(error.status))
            return res.status(error.status).json({success:false,error:error.message});
        logFailureSafely('api.route',"Age declaration error:",error.code||'error');
        return res.status(500).json({success:false,error:"Could not update age settings"});
    }
});

module.exports = router;
