'use strict';

// Mounted at /api before any responder. API results can depend on session,
// blocks, privacy, moderation and expiry even when a request is unauthenticated.
// Do not introduce shared response caching without a reviewed invalidation plan.
module.exports = function privateApiResponse(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    next();
};
