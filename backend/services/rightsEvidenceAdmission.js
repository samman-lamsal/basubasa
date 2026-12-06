"use strict";

// Admission boundary for new copyright and Reel-audio evidence references.
// This is a conservative interim guard, not permission to seal/delete media.
// All referenced media rows are locked on ONE transaction client in UUID order.
// Cleanup writers must lock the same media row before advancing a job state.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function admitRightsEvidenceMedia(client, ids) {
    if (!client || typeof client.query !== "function" || !Array.isArray(ids))
        throw new TypeError("A transaction client and media ID array are required");
    if (ids.some(id => typeof id !== "string" || !UUID.test(id)))
        throw new TypeError("Invalid evidence media ID");

    const unique = [...new Set(ids.map(id => id.toLowerCase()))].sort();
    if (!unique.length) return {allowed:true};

    // FOR SHARE conflicts with a cleanup/sealer's media FOR UPDATE. The locks
    // remain held until the caller's single transaction commits or rolls back.
    // Do not change this to an unlocked preflight SELECT.
    const locked = await client.query(`
        SELECT id, deleted_at
        FROM public.media_assets
        WHERE id = ANY($1::uuid[])
        ORDER BY id
        FOR SHARE
    `, [unique]);
    if (locked.rowCount !== unique.length ||
        locked.rows.some(row => row.deleted_at !== null))
        return {allowed:false,reason:"MEDIA_NOT_RETAINABLE"};

    const cleanup = await client.query(`
        SELECT media_id
        FROM public.basubasa_media_cleanup_queue
        WHERE media_id = ANY($1::uuid[])
          AND state IN ('tombstoned', 'retry', 'complete')
        LIMIT 1
    `, [unique]);
    if (cleanup.rowCount !== 0)
        return {allowed:false,reason:"MEDIA_CLEANUP_ALREADY_ADVANCED"};

    return {allowed:true};
}
module.exports = {admitRightsEvidenceMedia};
