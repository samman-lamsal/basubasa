"use strict";
// The ONE rule for showing a profile picture anywhere (profile page, post authors, the signed-in account): the
// normal_profiles row's avatar must be the owner's own ready image, not deleted, and approved for public delivery
// (human approval, or SQL 99 automatic approval when every automated check was clear). Otherwise NULL -> initials.
// `alias` is a fixed SQL alias chosen by the caller (never request input).
function approvedAvatarSQL(alias) {
  if (!/^[a-z_][a-z0-9_]{0,30}$/.test(alias)) throw new Error("Invalid SQL alias");
  return `(SELECT ${alias}.avatar_url FROM media_assets am_av
            WHERE am_av.id = ${alias}.avatar_media_id
              AND am_av.owner_account_id = ${alias}.account_id
              AND am_av.media_type = 'image' AND am_av.purpose = 'avatar' AND am_av.status = 'ready'
              AND am_av.deleted_at IS NULL AND am_av.storage_provider IN ('local', 'r2')
              AND am_av.public_delivery_status = 'approved' AND am_av.public_delivery_approved_at IS NOT NULL)`;
}
module.exports = { approvedAvatarSQL };
