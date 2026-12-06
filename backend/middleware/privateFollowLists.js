"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const pool=require("../db");

// Metadata counts remain public, but identities in private follower/following
// lists are disclosed only to the profile owner or an accepted follower.
module.exports=async function privateFollowLists(req,res,next) {
    res.set("Cache-Control","no-store");
    const target=req.params.accountId;
    const viewer=req.user?.id || null;
    try {
        const result=await pool.query(`
            SELECT 1 FROM accounts a
            JOIN normal_profiles np ON np.account_id=a.id
            WHERE a.id=$1::uuid AND a.account_type='normal'
              AND a.status='active'
              AND (a.suspended_until IS NULL OR a.suspended_until<=NOW())
              AND (
                  $2::uuid IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blocks b
                      WHERE (b.blocker_account_id=a.id AND b.blocked_account_id=$2::uuid)
                         OR (b.blocked_account_id=a.id AND b.blocker_account_id=$2::uuid)
                  )
              )
              AND (
                  np.is_private IS NOT TRUE OR
                  ( $2::uuid IS NOT NULL AND (
                       a.id=$2::uuid OR EXISTS (
                           SELECT 1 FROM follows f
                           WHERE f.follower_account_id=$2::uuid
                             AND f.followed_account_id=a.id
                       )
                  ))
              ) LIMIT 1`,[target,viewer]);
        if (!result.rowCount) return res.status(404).json({success:false,error:"User not found"});
        return next();
    } catch(error) {
        logFailureSafely('api.middleware',"Private follow list check error:",error);
        return res.status(500).json({success:false,error:"Could not load follow list"});
    }
};
