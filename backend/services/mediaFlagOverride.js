'use strict';
// Moderator override for MILD AI flags (owner decision 2026-11-14, after staging test T-41: cartoon/game art such as a
// sword clash is flagged "violence" and could never be shown, even after a person reviewed it).
//
// A moderator may release a photo the AI flagged ONLY when:
//  * every flagged category is in OVERRIDABLE (no sexual, sexual/minors, violence/graphic, self-harm, hate, illicit, ...);
//  * the automated policy did not quarantine it or escalate it to child safety (quarantined media cannot even be
//    previewed, so nobody could have looked at it);
//  * the moderator writes a reason (>= MIN_REASON characters), stored in the review audit (media_delivery_reviews.note);
//  * and, for delivery, the specialised hash check is still 'no_match' on the same bytes and the LATEST human decision
//    is that reasoned approval, given after the scan finished (a re-scan withdraws it).
// Child-safety signals and hash matches can never be overridden (D32 rejects them; the hash gate blocks delivery).
const OVERRIDABLE = Object.freeze(['violence', 'harassment']);
const MIN_REASON = 10;
const LIST = JSON.stringify(OVERRIDABLE); // ["violence","harassment"]: no quotes that could break the SQL literal

// SQL: the scan job `j` carries only overridable flags (at least one).
const sqlOverridableScan = (j = 'j') => `(${j}.status = 'review' AND ${j}.result_summary->>'flagged' = 'true'
    AND jsonb_typeof(${j}.result_summary->'triggered_categories') = 'array'
    AND jsonb_array_length(${j}.result_summary->'triggered_categories') > 0
    AND (${j}.result_summary->'triggered_categories') <@ '${LIST}'::jsonb)`;

// SQL: the latest human decision for media `m` is an approval with a written reason, given after scan `j` completed.
const sqlReasonedLatestApproval = (m = 'm', j = 'j') => `EXISTS (SELECT 1 FROM (
      SELECT r.decision, r.note, r.created_at FROM media_delivery_reviews r WHERE r.media_id = ${m}.id
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1) lr
    WHERE lr.decision = 'approve' AND length(btrim(coalesce(lr.note, ''))) >= ${MIN_REASON} AND lr.created_at >= ${j}.completed_at)`;

const isOverridable = categories => Array.isArray(categories) && categories.length > 0 && categories.every(c => OVERRIDABLE.includes(c));
const validReason = note => typeof note === 'string' && note.trim().length >= MIN_REASON;

module.exports = { OVERRIDABLE, MIN_REASON, sqlOverridableScan, sqlReasonedLatestApproval, isOverridable, validReason };
