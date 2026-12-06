"use strict";

// Review-only classifier, not an API or database writer. The empty default
// registry is intentional. No trusted historical evidence has been supplied.
// Evidence authenticity and creation-time semantics require independent review;
// matching these fields alone does not authenticate an audit record.
function classifyHistoricalIdentity(record, reviewedEvidence = []) {
    const unknown = reason => ({ mode: null, reason });
    if (!record || !["post", "comment", "notification"].includes(record.kind) ||
        !record.id || !record.accountId || !record.contextId) return unknown("incomplete-record");
    if (record.kind === "post" && record.contextId !== record.id) return unknown("invalid-post-context");
    if (record.mode != null) return unknown("already-classified-use-immutable-validation");
    const matches = reviewedEvidence.filter(e => e && e.kind === record.kind &&
        e.recordId === record.id && e.accountId === record.accountId &&
        e.contextId === record.contextId);
    if (record.aliasId != null) {
        if (matches.some(e => e.mode !== "anonymous")) return unknown("conflicting-reviewed-evidence");
        const a = record.alias;
        if (!a || a.id !== record.aliasId || a.accountId !== record.accountId ||
            a.contextId !== record.contextId || typeof a.publicAlias !== "string" ||
            a.publicAlias.length !== 13 || !/^anon_[0-9a-f]{8}$/.test(a.publicAlias)) {
            return unknown("invalid-anonymous-evidence");
        }
        return { mode: "anonymous", reason: "matching-alias", aliasId: a.id };
    }
    if (record.anonymousHistory === true || record.accountType === "anonymous") {
        return unknown("anonymous-evidence-without-valid-alias");
    }
    if (matches.length !== 1) return unknown("missing-or-conflicting-reviewed-evidence");
    const e = matches[0];
    if (e.mode !== "normal" || e.evidenceType !== "creation-identity-attestation" ||
        !/^[0-9a-f]{64}$/.test(e.sourceSHA256 || "") ||
        typeof e.reviewReference !== "string" || !e.reviewReference.trim() ||
        record.accountType !== "normal") return unknown("unsupported-evidence");
    return { mode: "normal", reason: "reviewed-creation-evidence", evidenceSHA256: e.sourceSHA256 };
}
module.exports = { classifyHistoricalIdentity };
