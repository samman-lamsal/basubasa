"use strict";
// A newly uploaded image must remain readable by the automatic image-safety
// worker. The source upload bound may be larger; apply this to the processed
// WebP before any storage PUT, journal reservation, or media INSERT.
const MAX_SCANNABLE_IMAGE_BYTES = 8_000_000;
module.exports = Object.freeze({MAX_SCANNABLE_IMAGE_BYTES});
