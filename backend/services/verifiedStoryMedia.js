'use strict';
const crypto = require('node:crypto');
const {boundedR2ReviewRead} = require('./boundedR2ReviewRead');
const {planPrivateRange,InvalidMediaRange} = require('./privateR2Range');
const {signedRead} = require('./readCapability');
const {MAX_SCANNABLE_IMAGE_BYTES} = require('./imageSafetyLimits');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;
const ETAG = /^"[^"\x00-\x1f\x7f]{1,254}"$/;
function unavailable() { return Object.assign(new Error('Verified Story media unavailable'), {code:'STORY_MEDIA_BYTES_UNAVAILABLE'}); }
function binding(story) {
    const video = story?.media_type === 'video';
    const mime = video ? 'video/mp4' : 'image/webp';
    const size = Number(story?.size_bytes);
    const key = video ? `reels/videos/${story?.media_id}.mp4` : `posts/images/${story?.media_id}.webp`;
    if (!story || !UUID.test(story.media_id || '') || !['image','video'].includes(story.media_type) ||
        story.mime_type !== mime || story.object_key !== key || !SHA.test(story.scan_sha256 || '') ||
        !Number.isSafeInteger(size) || size < (video ? 16 : 1) ||
        (video ? size >= 50_000_000 : size > MAX_SCANNABLE_IMAGE_BYTES)) throw unavailable();
    return {kind:video ? 'reels' : 'images', key, mime, size};
}
function matches(meta, b, etag) {
    return meta && Number(meta.ContentLength) === b.size && meta.ContentType === b.mime &&
        meta.ETag === etag && meta.ContentRange == null;
}
// Hash the entire conditional object, but retain only the requested response
// range (at most 1 MiB for video). No bytes leave this process before verification.
async function readVerifiedStoryRange({story, r2, rangeHeader, timeoutMs}) {
    const snapshot = Object.freeze({...story});
    const b = binding(snapshot);
    const plan = planPrivateRange({mimeType:b.mime,size:b.size,rangeHeader});
    const bytes = Buffer.alloc(plan.length);
    try {
        await boundedR2ReviewRead(r2, async storage => {
            const head = await storage.headObject({kind:b.kind,key:b.key});
            if (!ETAG.test(head?.ETag || '') || !matches(head,b,head.ETag)) throw unavailable();
            const result = await storage.getObject({kind:b.kind,key:b.key,ifMatch:head.ETag});
            // boundedR2ReviewRead retains/destroys bodies even on invalid metadata.
            if (!matches(result,b,head.ETag) || typeof result?.Body?.[Symbol.asyncIterator] !== 'function') throw unavailable();
            const hash = crypto.createHash('sha256');
            let count = 0;
            for await (const chunk of result.Body) {
                if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw unavailable();
                const end = count + chunk.byteLength;
                if (end > b.size) throw unavailable();
                hash.update(chunk);
                const startCopy = Math.max(count,plan.start), endCopy = Math.min(end,plan.end + 1);
                if (endCopy > startCopy) bytes.set(chunk.subarray(startCopy-count,endCopy-count),startCopy-plan.start);
                count = end;
            }
            if (count !== b.size || hash.digest('hex') !== snapshot.scan_sha256) throw unavailable();
            if (!matches(await storage.headObject({kind:b.kind,key:b.key}),b,head.ETag)) throw unavailable();
        }, timeoutMs);
        return {bytes, plan, snapshot};
    } catch {
        bytes.fill(0);
        throw unavailable();
    }
}
function sameBinding(before, after) {
    return after && ['id','account_id','media_id','object_key','mime_type','media_type','scan_sha256']
        .every(k => before[k] === after[k]) && Number(before.size_bytes) === Number(after.size_bytes);
}
// Both callers supply their exact Story/Highlight lookup again after I/O. It
// re-evaluates expiry, retention, ownership, privacy, blocks and moderation.
async function serveVerifiedStoryMedia({req,res,pool,r2,lookup,notFound}) {
    const story = await lookup();
    if (!story) return notFound(res);
    let verified;
    try {
        try { verified = await readVerifiedStoryRange({story,r2,rangeHeader:req.get('Range')}); }
        catch (error) {
            if (error instanceof InvalidMediaRange) res.set('Content-Range',`bytes */${Number(story.size_bytes)}`);
            throw error;
        }
        const current = await lookup();
        if (!sameBinding(verified.snapshot,current)) return notFound(res);
        // Original middleware authentication does not survive a slow object read.
        const state = await signedRead(pool,{user:req.user,operation:'account'});
        if (state?.outcome !== 'ok' || state.account?.auth_version !== req.user.authVersion ||
            state.account.account_type !== 'normal' || !['active','restricted'].includes(state.account.status) ||
            !state.account.email_verified_at) return notFound(res);
        if (req.aborted || res.destroyed) return;
        const {plan,bytes} = verified;
        res.set({'Content-Type':story.mime_type,'Content-Length':String(plan.length)});
        if (plan.partial) res.set('Content-Range',plan.contentRange);
        res.status(plan.partial ? 206 : 200);
        // res.end can retain the Buffer until the socket write finishes; clear
        // only on completion/close, never immediately after scheduling output.
        const clear = () => bytes.fill(0);
        res.once('finish',clear); res.once('close',clear);
        if (req.method === 'HEAD') res.end(); else res.end(bytes);
        verified = null;
    } finally {
        if (verified) verified.bytes.fill(0);
    }
}
module.exports = {readVerifiedStoryRange,serveVerifiedStoryMedia};
