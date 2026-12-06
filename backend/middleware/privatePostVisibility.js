
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const { signedRead } = require('../services/readCapability');
'use strict';
// Phase 2D17K review-only overlay. Source-level identity reader gate remains CLOSED.
// The DB function returns decisions, NEVER owner/profile/account metadata.
const pool = require('../db');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
async function decide(postId,user,purpose){
 const r=await signedRead(pool,{user,operation:'visibility',postId,purpose});
 if(r.outcome==='invalid')return 'hidden';
 if(!['allow','hidden','not_found','blocked'].includes(r.decision))throw Error('Invalid visibility response');
 return r.decision;
}
async function requirePrivatePostAccess(req, res, next, postId) {
    // Retain original validators' behavior for missing/malformed ID.
    if (typeof postId !== 'string' || !UUID.test(postId)) return next();
    try {
        const decision = await decide(postId, req.user || null, 'private');
        if (decision === 'allow') return next();
        if (decision === 'hidden' || decision === 'not_found') {
            res.set('Cache-Control', 'no-store');
            return res.status(404).json({success: false, error: 'Post not found'});
        }
        throw new Error('Unexpected private gate decision');
    } catch (err) {
        logFailureSafely('api.middleware','Private post visibility error:', err);
        return res.status(500).json({success: false, error: 'Cannot verify post visibility'});
    }
}
function fromParam(req, res, next) {
    return requirePrivatePostAccess(req, res, next, req.params.postId);
}
function fromBody(req, res, next) {
    return requirePrivatePostAccess(req, res, next, req.body?.postId);
}
// Express recognizes ordinary request handlers only when declared arity is <= 3.
// Keep the parameterized authorization helper PRIVATE: it has extra arguments
// and MUST NOT be registered directly as middleware.
async function requireReadablePostAccess(req, res, next, suppliedPostId, interaction = false) {
    res.set('Cache-Control', 'no-store');
    const postId = suppliedPostId === undefined ? req.params.postId : suppliedPostId;
    if (typeof postId !== 'string' || !UUID.test(postId)) {
        return res.status(400).json({success: false, error: 'Invalid post ID'});
    }
    try {
        const decision = await decide(postId, req.user || null, interaction ? 'interact' : 'read');
        if (decision === 'allow') return next();
        if (interaction && decision === 'blocked') {
            return res.status(403).json({success: false, error: 'You cannot interact with this user'});
        }
        return res.status(404).json({success: false, error: 'Post not found'});
    } catch (err) {
        logFailureSafely('api.middleware','Post read authorization error:', err);
        return res.status(500).json({success: false, error: 'Cannot verify post visibility'});
    }
}
// These are genuine (req, res, next) Express middleware handlers.
function fromReadableParam(req, res, next) {
    return requireReadablePostAccess(req, res, next, req.params.postId, false);
}
function fromReadableBody(req, res, next) {
    return requireReadablePostAccess(req, res, next, req.body?.postId || null, true);
}
function fromWritableParam(req, res, next) {
    return requireReadablePostAccess(req, res, next, req.params.postId, true);
}
module.exports = {fromParam, fromBody, fromReadableParam,
                  fromReadableBody, fromWritableParam};
