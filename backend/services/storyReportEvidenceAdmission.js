"use strict";

// Serialized, pre-insertion media admission for Story reports. The existing
// basubasa_story_report_evidence_hold_v1 trigger remains the DB backstop.
// Cleanup/sealers must lock media_assets FOR UPDATE before advancing state.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function admitStoryReportEvidence(client, storyId) {
  if (!client || typeof client.query !== "function" ||
      typeof storyId !== "string" || !UUID.test(storyId))
    throw new TypeError("Transaction client and Story UUID required");

  // Discovery is advisory only. Every value is checked again AFTER the media
  // row is exclusively locked. No lock-upgrade from FOR SHARE is required.
  const discovered = await client.query(
    `SELECT media_id FROM public.stories WHERE id=$1 AND deleted_at IS NULL`, [storyId]);
  if (discovered.rowCount !== 1 || !discovered.rows[0]?.media_id)
    return {allowed:false,reason:"STORY_UNAVAILABLE"};
  const mediaId = discovered.rows[0].media_id;
  if (typeof mediaId !== "string" || !UUID.test(mediaId))
    return {allowed:false,reason:"MEDIA_UNAVAILABLE"};

  const media = await client.query(
    `SELECT id, owner_account_id, deleted_at, status FROM public.media_assets
      WHERE id=$1 FOR UPDATE`, [mediaId]);
  if (media.rowCount !== 1 || media.rows[0].deleted_at !== null ||
      media.rows[0].status !== "ready")
    return {allowed:false,reason:"MEDIA_UNAVAILABLE"};

  // The Story is locked second, consistently after media. Prevent concurrent
  // Story deletion or ownership/attachment changes before report insertion.
  const story = await client.query(
    `SELECT id, account_id, media_id FROM public.stories
      WHERE id=$1 AND deleted_at IS NULL FOR SHARE`, [storyId]);
  if (story.rowCount !== 1 || story.rows[0].media_id !== mediaId ||
      story.rows[0].account_id !== media.rows[0].owner_account_id)
    return {allowed:false,reason:"STORY_CHANGED"};

  const cleanup = await client.query(
    `SELECT state FROM public.basubasa_media_cleanup_queue
      WHERE media_id=$1
      /* candidate/held are admitted; tombstoned/retry/complete are observed
         explicitly and rejected below. */
      LIMIT 1`, [mediaId]);
  // Allow only known nonterminal queue states. Unknown/future states fail closed.
  if (cleanup.rowCount !== 0 &&
      (cleanup.rowCount !== 1 || !['candidate','held'].includes(cleanup.rows?.[0]?.state)))
    return {allowed:false,reason:"MEDIA_CLEANUP_ALREADY_ADVANCED"};

  // This is NOT yet authorization to run the future deletion sealer. Admission
  // against deletion-seal states and cross-writer rights preservation remains
  // a separate release blocker until its migration is reviewed and activated.
  return {allowed:true,mediaId,ownerId:story.rows[0].account_id};
}

module.exports = {admitStoryReportEvidence};
