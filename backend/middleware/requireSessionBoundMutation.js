"use strict";
// Only mutation routes use this gate. Existing legacy JWTs may remain valid for
// read-only requests until their natural expiry, never for signed comment writes.
// The session ID must first pass the actual requireAuth session-validation check.
function requireSessionBoundMutation(req,res,next) {
 if (!req.user || typeof req.user.sessionId !== 'string') {
   return res.status(401).json({success:false,error:'Session-bound authentication required'});
 }
 next();
}
module.exports=requireSessionBoundMutation;
