'use strict';
// Retained compatibility entry point; no weaker private-only scan policy.
const {findAuthorizedMedia} = require('./publicMediaAccess');
module.exports = (mediaId,viewerId) => findAuthorizedMedia(mediaId,viewerId,'private');
