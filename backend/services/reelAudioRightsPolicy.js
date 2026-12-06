'use strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validId = value => typeof value === 'string' && UUID.test(value);
const textInRange = (x, lo, hi) => typeof x === 'string' && x.trim().length >= lo && x.trim().length <= hi && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(x);

function validateOpenCase(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(k => !['basis', 'reason', 'evidenceRef'].includes(k))) return null;
    if (!['copyright_notice', 'license_revoked', 'owner_request'].includes(body.basis) ||
        !textInRange(body.reason, 30, 2000) || !textInRange(body.evidenceRef, 4, 300)) return null;
    // Never accept public links as proof-storage references; keep evidence in private systems.
    if (!/^[a-zA-Z0-9][a-zA-Z0-9/_:.\-]{3,299}$/.test(body.evidenceRef) ||
        /^(?:https?:|file:|s3:|r2:|\/)/i.test(body.evidenceRef) ||
        body.evidenceRef.split('/').some(p => p === '.' || p === '..')) return null;
    return {basis:body.basis, reason:body.reason.trim(), evidenceRef:body.evidenceRef};
}
function validateDecision(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(k => k !== 'action' && k !== 'note')) return null;
    if (!['dismiss', 'request_mute'].includes(body.action) || !textInRange(body.note, 30, 2000)) return null;
    return { action:body.action, note:body.note.trim() };
}
function validateAppeal(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(k => !['statement','signature','goodFaith'].includes(k))) return null;
    if (!textInRange(body.statement,30,3000) || !textInRange(body.signature,3,160) || body.goodFaith !== true) return null;
    return {statement:body.statement.trim(),signature:body.signature.trim()};
}
const canAppeal = status => ['mute_queued','rendered','muted'].includes(status);
const canStartRender = status => status === 'mute_queued';
module.exports={ validId, validateOpenCase, validateDecision, validateAppeal, canAppeal, canStartRender };
