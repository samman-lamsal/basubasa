"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { transitionReadiness, REQUIRED_CHECKS } = require("./identityTransition");
const { IDENTITY_SCHEMA_READY, IDENTITY_WRITERS_READY } = require("./identitySchemaReadiness");

/**
 * Advisory readiness assessment. It NEVER changes IDENTITY_SCHEMA_READY or
 * IDENTITY_WRITERS_READY and never promotes source-text greps or trigger-name
 * presence to proof of enforcement. Only mechanically derived catalog facts
 * (column presence, no default) may set a check; everything else stays false
 * until reviewed evidence exists outside this module.
 */

// Files hashed together as the reviewed identity source set. Missing file => null digest.
const IDENTITY_SOURCE_FILES = Object.freeze([
    "services/postIdentity.js", "services/identitySchemaReadiness.js", "services/identityTransition.js",
    "services/createComment.js", "services/createCommentV2.js",
    "services/commentCreateV2Contract.js", "services/commentCreationProof.js",
    "routes/posts.js", "routes/comments.js", "routes/reactions.js",
    "routes/follows.js", "routes/reels.js", "routes/notifications.js"
]);
const EXPAND_SQL = "migrations/20261015_batch1_identity_expand.sql";

const MODE_COLUMNS = Object.freeze([
    ["posts", "posting_mode"], ["comments", "author_mode"],
    ["reel_comments", "author_mode"], ["notifications", "actor_mode"]
]);
const GUARD_TRIGGERS = Object.freeze({
    basubasa_post_identity_guard: "posts",
    basubasa_alias_identity_guard: "anonymous_aliases"
});

const COLUMN_SQL = `
    SELECT c.relname AS table_name, a.attname AS column_name,
           a.attnotnull AS not_null, a.atthasdef AS has_default
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
       AND a.attnum > 0 AND NOT a.attisdropped
       AND ((c.relname = 'posts' AND a.attname = 'posting_mode')
         OR (c.relname = 'comments' AND a.attname = 'author_mode')
         OR (c.relname = 'reel_comments' AND a.attname = 'author_mode')
         OR (c.relname = 'notifications' AND a.attname = 'actor_mode'))`;
const ROUTINE_SQL = `
    SELECT p.proname AS routine_name
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('basubasa_comment_create_v1', 'basubasa_comment_create_v2',
                         'basubasa_comment_edit_v2', 'basubasa_comment_delete_v2')`;
const TRIGGER_SQL = `
    SELECT t.tgname AS trigger_name, c.relname AS table_name,
           t.tgenabled AS enabled, t.tgtype AS trigger_type
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND n.nspname = 'public'
       AND t.tgname IN ('basubasa_post_identity_guard', 'basubasa_alias_identity_guard')`;

function safeResolve(root, rel) {
    if (typeof rel !== "string" || rel === "") return null;
    const base = path.resolve(root);
    const full = path.resolve(base, rel);
    return full.startsWith(base + path.sep) ? full : null;
}
// Regular files only; symlinks and paths escaping root are refused.
function readFileSafe(root, rel) {
    try {
        const full = safeResolve(root, rel);
        if (!full) return null;
        // Reject symlinks along the entire path, including parent directories.
        const base = path.resolve(root);
        const baseStat = fs.lstatSync(base);
        if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) return null;
        const segments = path.relative(base, full).split(path.sep);
        let current = base;
        for (let i = 0; i < segments.length; i++) {
            current = path.join(current, segments[i]);
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink()) return null;
            if (i < segments.length - 1 && !stat.isDirectory()) return null;
            if (i === segments.length - 1 && !stat.isFile()) return null;
        }
        return fs.readFileSync(full);
    } catch {
        return null;
    }
}

/**
 * Static text signals. These are NOT proof: a grep cannot establish a complete
 * writer inventory (alternate writers, imports, other deployments). Output shape
 * is retained for compatibility; assessReadiness never promotes these to checks.
 * Insert-kind names must be confirmed against services/postIdentity.js.
 */
function verifyStaticIdentityWriters(root = path.resolve(__dirname, "..")) {
    // Post Comment creation is a DATABASE routine (basubasa_comment_create_v1/v2):
    // JS only passes the mode. Persistence of author_mode / notification actor_mode
    // inside that routine cannot be established from source text.
    const signals = { writerInventoryComplete: false, allWritersPersistModes: false, reelCommentWritersPersistModes: false,
        commentModeDbPersistenceUnverified: true };
    const read = rel => { const b = readFileSafe(root, rel); return b === null ? null : b.toString("utf8"); };
    const posts = read("routes/posts.js"), reels = read("routes/reels.js"),
        reactions = read("routes/reactions.js"), follows = read("routes/follows.js"),
        notifs = read("routes/notifications.js"), expand = read(EXPAND_SQL),
        // The Comment writer is NOT routes/comments.js: it delegates to these handlers.
        commentV2 = read("services/createCommentV2.js");
    if ([posts, reels, reactions, follows, notifs, expand, commentV2].includes(null)) return signals;

    const calls = (src, kind) => new RegExp(`identityInsert\\s*\\(\\s*["']${kind}["']`).test(src);
    const postsMode = calls(posts, "post");
    const commentsMode = /basubasa_comment_create_v2/.test(commentV2) && /authorMode/.test(commentV2);
    const reelsMode = calls(reels, "reelComment");
    const notificationWriters = calls(reactions, "notification") && calls(follows, "notification") && calls(reels, "notification");
    const notifReader = notifs.includes("actor_mode") || notifs.includes("notificationMode");
    signals.writerInventoryComplete = postsMode && commentsMode && reelsMode && notificationWriters && notifReader;
    signals.allWritersPersistModes = postsMode && commentsMode && reelsMode && notificationWriters;
    signals.reelCommentWritersPersistModes = reelsMode && expand.includes("reel_comments ADD COLUMN author_mode");
    return signals;
}

function guardShapeOk(rows, name, table) {
    // Row-level BEFORE trigger on the right table, enabled (origin/always), INSERT+UPDATE.
    return rows.some(r => {
        const t = Number(r.trigger_type);
        return r.trigger_name === name && r.table_name === table &&
            (r.enabled === "O" || r.enabled === "A") &&
            (t & 1) === 1 && (t & 2) === 2 && (t & 4) === 4 && (t & 16) === 16;
    });
}

const NEGATIVE_CATALOG = Object.freeze({
    databaseConnected: false, columnsVerified: false, guardsInstalled: false, rolesVerified: false
});

/**
 * Read-only pg_catalog inspection (pg_catalog is not privilege-filtered like
 * information_schema). Caller supplies a client in a sanitized/approved
 * environment. Guard "installed" means shape only, NOT that function bodies
 * enforce immutability. Errors surface as a short code, never the message.
 */
async function verifyCatalogReadiness(client) {
    if (!client || typeof client.query !== "function") return { ...NEGATIVE_CATALOG };
    try {
        const colRows = (await client.query(COLUMN_SQL)).rows || [];
        const trigRows = (await client.query(TRIGGER_SQL)).rows || [];
        // Presence only: says nothing about body, owner, grants or approval.
        const commentRoutinesPresent = [...new Set((await client.query(ROUTINE_SQL)).rows
            .map(r => r.routine_name))].sort();

        const seen = new Map();
        for (const r of colRows) seen.set(`${r.table_name}.${r.column_name}`, r);
        const columnsVerified = MODE_COLUMNS.every(([t, c]) => {
            const r = seen.get(`${t}.${c}`);
            // A column default would silently infer identity for legacy/old-writer rows.
            return !!r && r.has_default === false;
        });
        const guardsInstalled = Object.entries(GUARD_TRIGGERS)
            .every(([name, table]) => guardShapeOk(trigRows, name, table));

        return { databaseConnected: true, columnsVerified, guardsInstalled, rolesVerified: false, commentRoutinesPresent };
    } catch (e) {
        const code = typeof e?.code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(e.code) ? e.code : "QUERY_FAILED";
        return { ...NEGATIVE_CATALOG, error: code };
    }
}

function computeSourceHashes(root = path.resolve(__dirname, ".."), options = {}) {
    const fileHash = rel => {
        const buf = readFileSafe(root, rel);
        return buf === null ? null : crypto.createHash("sha256").update(buf).digest("hex");
    };
    let sourceSHA256 = null;
    const parts = IDENTITY_SOURCE_FILES.map(rel => [rel, fileHash(rel)]);
    if (parts.every(([, h]) => h !== null)) {
        const h = crypto.createHash("sha256");
        for (const [rel, digest] of parts) h.update(`${rel}\0${digest}\n`);
        sourceSHA256 = h.digest("hex");
    }
    return {
        sourceSHA256,
        schemaSHA256: fileHash(EXPAND_SQL),
        // Classification artifact path must be supplied explicitly; none is assumed.
        classificationSHA256: options.classificationPath ? fileHash(options.classificationPath) : null
    };
}

async function assessReadiness(client = null, root = path.resolve(__dirname, ".."), options = {}) {
    const staticSignals = verifyStaticIdentityWriters(root);
    const catalog = await verifyCatalogReadiness(client);
    const hashes = computeSourceHashes(root, options);

    const checks = {};
    for (const key of REQUIRED_CHECKS) checks[key] = false;
    // Only mechanically derived catalog fact. All other checks need reviewed
    // evidence (behavior of guard bodies, writer inventory, tests, roles, approval).
    checks.columnsVerified = catalog.columnsVerified === true;

    const result = transitionReadiness({ version: "batch1-identity-v1", ...hashes, checks });

    return {
        identitySchemaReadyFlag: IDENTITY_SCHEMA_READY,
        identityWritersReadyFlag: IDENTITY_WRITERS_READY,
        readyForCutoverReview: result.readyForCutoverReview,
        remainingBlockers: result.blockers,
        databaseVerified: false, // connectivity alone is not verification
        databaseReachable: catalog.databaseConnected,
        catalogSignals: { columnsVerified: catalog.columnsVerified, guardShapesInstalled: catalog.guardsInstalled,
            commentRoutinesPresent: catalog.commentRoutinesPresent || [],
            ...(catalog.error ? { error: catalog.error } : {}) },
        staticSignals,
        staticWritersVerified: false,
        activationGate: "Advisory only. IDENTITY_SCHEMA_READY / IDENTITY_WRITERS_READY change only by authorized, reviewed source edit."
    };
}

module.exports = { assessReadiness, verifyStaticIdentityWriters, verifyCatalogReadiness,
    computeSourceHashes, IDENTITY_SOURCE_FILES };
