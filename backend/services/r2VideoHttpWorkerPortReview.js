"use strict";
// Review-only future video cutover bridge. The Reel and Story source latches
// remain false. An explicitly constructed worker assembly is required; do
// not infer journal authority from req.user, the web pool, or environment.
const {isVideoHttpWorkerAssembly} = require(
    "../../review_proposals/r2VideoDedicatedHttpWorkerAssembly_REVIEW_ONLY.cjs"
);
function unavailable() {
    const error = new Error("Dedicated video-worker assembly unavailable");
    error.code = "R2_VIDEO_DEDICATED_WORKER_REQUIRED";
    return error;
}
function requireTrustedVideoWorker(req) {
    const worker = req?.app?.locals?.basubasaVideoWorkerAssembly;
    if (!isVideoHttpWorkerAssembly(worker) ||
        typeof worker.attachReel !== "function" ||
        typeof worker.attachStory !== "function") {
        throw unavailable();
    }
    return worker;
}
// The signed SQL handoff requires a DIFFERENT source-issued assembly. A
// journal-only worker must never be accepted as an atomic attachment writer.
function requireSignedVideoWorker(req) {
    const {isSignedVideoHttpAssembly} = require(
        "../../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs"
    );
    const worker = req?.app?.locals?.basubasaSignedVideoAssembly;
    if (!isSignedVideoHttpAssembly(worker) ||
        typeof worker.attachReel !== "function" ||
        typeof worker.attachStory !== "function") throw unavailable();
    return worker;
}
module.exports = {requireTrustedVideoWorker,requireSignedVideoWorker};
