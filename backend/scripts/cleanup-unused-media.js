"use strict";
// Basubasa Stage 3E. This retired script bypassed the queue, the media
// tombstone/audit process, the 30-day retention window, and Story/Highlight
// references. Keeping the original filename as a non-destructive stopper
// protects any pre-existing cron invocation from deleting user media.
console.error("BASUBASA LEGACY CLEANUP DISABLED: no files or database rows changed. Use the audited cleanup queue after release validation.");
process.exitCode = 1;
