"use strict";
const pool = require("../db");
const visibleOwner = `
  FROM public.story_highlights h
  JOIN public.accounts a ON a.id=h.account_id AND a.account_type='normal'
  JOIN public.normal_profiles np ON np.account_id=h.account_id
  WHERE h.deleted_at IS NULL AND a.status='active'
    AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
    AND (a.suspended_until IS NULL OR a.suspended_until <= NOW())
    AND (a.id=$2::uuid OR
       (np.is_private IS FALSE AND $2::uuid IS NOT NULL) OR
       EXISTS(SELECT 1 FROM public.follows f
              WHERE f.followed_account_id=a.id AND f.follower_account_id=$2::uuid))
    AND NOT EXISTS(SELECT 1 FROM public.blocks b
       WHERE (b.blocker_account_id=$2::uuid AND b.blocked_account_id=a.id)
          OR (b.blocker_account_id=a.id AND b.blocked_account_id=$2::uuid))`;
const fields = `h.id,h.account_id,h.title,h.created_at,h.updated_at`;
async function visibleHighlight(highlightId,viewerId,db=pool){
  const r=await db.query(`SELECT ${fields} ${visibleOwner} AND h.id=$1::uuid LIMIT 1`,[highlightId,viewerId]);
  return r.rows[0]||null;
}
async function listVisibleHighlights(accountId,viewerId){
  const r=await pool.query(`SELECT ${fields} ${visibleOwner} AND h.account_id=$1::uuid
    ORDER BY h.created_at DESC,h.id DESC LIMIT 20`,[accountId,viewerId]);
  return r.rows;
}
module.exports={visibleHighlight,listVisibleHighlights};
