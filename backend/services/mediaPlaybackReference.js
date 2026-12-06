"use strict";

// Shared response contract for post images and Reel media.
// Never put JWTs in URLs. The client must fetch private media with its
// Authorization: Bearer header; /api/media/private/... rechecks every request.
const mediaPublicUrl = require("./mediaPublicUrl");
const BASE = (process.env.PUBLIC_BASE_URL || "https://basubasa.com").replace(/\/+$/, "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function responseReference({ id, url, isPrivate }) {
    const mediaId = typeof id === "string" && UUID.test(id) ? id : null;
    if (url == null) {
        return { url: null, authRequired: false, transport: null };
    }
    if (typeof url !== "string" || !mediaId) {
        return { url: null, authRequired: Boolean(isPrivate), transport: null };
    }
    if (!isPrivate) {
        return { url, authRequired: false, transport: "public" };
    }
    const publicR2 = `${BASE}/api/media/public/${mediaId}`;
    if (url === publicR2) {
        return {
            url: `${BASE}/api/media/private/${mediaId}`,
            authRequired: true,
            transport: "bearer-fetch"
        };
    }
    // Local media still uses the Nginx auth_request gate. A browser must
    // supply Authorization itself; a plain <img>/<video> will not do so.
    if (url === `${BASE}/media/posts/images/${mediaId}.webp` ||
        url === `${BASE}/media/reels/videos/${mediaId}.mp4` ||
        url === `${BASE}/media/reels/thumbnails/${mediaId}.webp`) {
        return { url, authRequired: true, transport: "bearer-fetch" };
    }
    // Unknown/legacy addresses fail closed for private responses.
    return { url: null, authRequired: true, transport: null };
}

function postMediaFields(post, isPrivate = false) {
    if (post.identity_validated !== true && require("./postIdentity").publicAuthor(post) === null) {
        return { mediaId: null, mediaUrl: null, mediaRequiresAuth: false, mediaTransport: null };
    }
    // An explicitly classified, alias-free normal Post is not anonymous just
    // because its owner later comments anonymously in the same conversation.
    // Never apply this exception to legacy/unclassified or closed-gate rows.
    const verifiedNormalPost = require("./postIdentity").IDENTITY_SCHEMA_READY === true &&
        post.identity_mode === "normal" && post.anonymous_alias_id == null &&
        require("./postIdentity").publicAuthor(post)?.type === "normal";
    if (post.anonymous_context_exists === true && post.anonymous_alias_id == null && !verifiedNormalPost) {
        return { mediaId: null, mediaUrl: null, mediaRequiresAuth: false, mediaTransport: null };
    }
    if (post.anonymous_alias_id != null && post.media_url != null) {
        const id = post.media_id;
        const allowed = typeof id === "string" && UUID.test(id) && (
            post.media_url === `${BASE}/api/media/public/${id}` ||
            post.media_url === `${BASE}/media/posts/images/${id}.webp`
        );
        if (!allowed) {
            return { mediaId: null, mediaUrl: null, mediaRequiresAuth: false, mediaTransport: null };
        }
    }
    const descriptor = responseReference({
        id: post.media_id,
        url: post.media_url,
        isPrivate
    });
    return {
        mediaId: post.media_id || null,
        mediaUrl: descriptor.url,
        mediaRequiresAuth: descriptor.authRequired,
        mediaTransport: descriptor.transport
    };
}

function reelMediaFields(media, isPrivate = false) {
    const originalUrl = mediaPublicUrl({
        id: media.id,
        storage_provider: media.storageProvider,
        object_key: media.objectKey
    });
    const descriptor = responseReference({id: media.id,url: originalUrl,isPrivate});
    return {
        mediaId: media.id,
        url: descriptor.url,
        requiresAuth: descriptor.authRequired,
        transport: descriptor.transport
    };
}

module.exports = { responseReference, postMediaFields, reelMediaFields };
