'use strict';
// A bounded, read-only inspection plan. No mutation or delete is provided.
const MAX_CANDIDATES = 50;
const AGE_HOURS = 48;
const SQL = `
  SELECT i.media_id::text AS media_id,
         i.object_key, i.status,
         i.created_at,
         m.id::text AS recorded_media_id,
         m.object_key AS recorded_object_key,
         m.storage_provider AS recorded_provider
  FROM public.story_video_upload_intents i
  LEFT JOIN public.media_assets m ON m.id=i.media_id
  WHERE i.created_at < NOW()-INTERVAL '48 hours'
    AND (i.status IN ('uploading','needs_reconciliation')
         OR (i.status='committed' AND m.id IS NULL))
  ORDER BY i.created_at ASC,i.media_id ASC
  LIMIT $1::integer`;
const KEY_PATTERN = /^reels\/videos\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.mp4$/;
const empty = () => ({
  selected:0,
  inconsistent_database_reference:0,
  invalid_key:0,
  remote_present:0,
  remote_missing:0,
  remote_unknown:0,
  not_checked:0,
  uploading:0,
  needs_reconciliation:0,
  committed_without_media:0,
  truncated:false
});
function classifyHeadFailure(error) {
  const code=String(error?.name||error?.Code||error?.code||'');
  const status=Number(error?.$metadata?.httpStatusCode||error?.statusCode||0);
  if (code==='NotFound'||code==='NoSuchKey'||status===404) return 'remote_missing';
  return 'remote_unknown'; // 403, throttles, timeouts and provider errors are NOT absence.
}
async function reviewRows(rows,{head=null,limit=MAX_CANDIDATES}={}) {
  if (!Array.isArray(rows)||!Number.isInteger(limit)||limit<1||limit>MAX_CANDIDATES)
    throw new Error('Invalid reconciliation window');
  if(rows.length>limit)throw Error('Unbounded candidate list refused');
  const totals=empty();
  totals.selected=rows.length;
  for (const row of rows) {
    if(!['uploading','needs_reconciliation','committed'].includes(row.status))throw Error('Unexpected journal status');
    if(row.status==='committed')totals.committed_without_media++;
    else totals[row.status]++;
    // Key and metadata consistency are checked BEFORE any optional cloud HEAD.
    const match=KEY_PATTERN.exec(row.object_key||'');
    if(!match||match[1]!==String(row.media_id).toLowerCase()) {totals.invalid_key++;continue;}
    if(row.recorded_media_id) {totals.inconsistent_database_reference++;continue;}
    if(!head) {totals.not_checked++;continue;}
    try {
      const response=await head({kind:'reels',key:row.object_key});
      if(response && Number.isSafeInteger(Number(response.ContentLength)) && Number(response.ContentLength)>0)
        totals.remote_present++;
      else totals.remote_unknown++;
    } catch(error) {
      totals[classifyHeadFailure(error)]++;
    }
  }
  return totals;
}
module.exports={SQL,MAX_CANDIDATES,AGE_HOURS,KEY_PATTERN,reviewRows,classifyHeadFailure};
