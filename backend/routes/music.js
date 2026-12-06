'use strict';
const {logError:logFailureSafely}=require('../services/safeErrorLog');

/** Music Stage 1: search only, with rights gating. No audio downloads, writes, or mixing yet. */
const express = require('express');
const pool = require('../db');
const requireAuth = require('../middleware/auth');
const { isPrivateMusicKey, MAX_PREVIEW_BYTES } = require('../services/reelMusicSelection');
const { planPreviewRange } = require('../services/musicPreview');
const { parseSearch, parseLimit, parsePage, escapeLike, validTrackId } = require('../services/musicPolicy');
const router = express.Router();
const error = (res, status, message) => res.status(status).json({ success: false, error: message });
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (process.env.BASUBASA_MUSIC_ENABLED !== '1') return error(res, 404, 'API endpoint not found');
  return next();
});
// Fail closed. A track never appears in search until a human has verified
// worldwide UGC, synchronization, mobile, preview and advertising rights.
const active = `status='approved'
  AND rights_verified_at IS NOT NULL AND rights_evidence_ref IS NOT NULL
  AND audio_object_key IS NOT NULL AND preview_object_key IS NOT NULL
  AND rights_revoked_at IS NULL
  AND sync_allowed IS TRUE AND ugc_allowed IS TRUE AND ads_allowed IS TRUE
  AND mobile_allowed IS TRUE AND worldwide_allowed IS TRUE AND preview_allowed IS TRUE
  AND (license_starts_at IS NULL OR license_starts_at <= clock_timestamp())
  AND (license_expires_at IS NULL OR license_expires_at > clock_timestamp())`;
const fields = `id, title, artist, genre, duration_ms AS "durationMs", provider`;
const shape = row => ({ id: row.id, title: row.title, artist: row.artist,
  genre: row.genre, durationMs: row.durationMs, provider: row.provider,
  // Preview requires a signed-in fetch with an Authorization header (not an HTML <audio src>).
  previewUrl: `/api/music/tracks/${row.id}/preview`, previewRequiresAuth: true });
function handleDbError(res, e) {
  logFailureSafely('api.route','Music library query failed:', e.code || e.name || 'unknown');
  return error(res, 503, 'Music library temporarily unavailable');
}
router.get('/search', async (req, res) => {
  const q = parseSearch(req.query.q);
  const limit = parseLimit(req.query.limit);
  const page = parsePage(req.query.page);
  if (!q || limit === null || page === null) return error(res, 400, 'Invalid music search parameters');
  try {
    // Escape LIKE wildcards to avoid unexpected full-table wildcard searches.
    const pattern = `%${escapeLike(q)}%`;
    const result = await pool.query(`SELECT ${fields}
      FROM public.basubasa_music_tracks
      WHERE ${active} AND (title ILIKE $1 ESCAPE '\\' OR artist ILIKE $1 ESCAPE '\\' OR genre ILIKE $1 ESCAPE '\\')
      ORDER BY featured_rank ASC NULLS LAST, title ASC, id ASC LIMIT $2 OFFSET $3`,
      [pattern, limit, page * limit]);
    return res.json({ success: true, tracks: result.rows.map(shape), page, limit,
      hasMore: result.rows.length === limit });
  } catch (e) { return handleDbError(res, e); }
});
router.get('/featured', async (req, res) => {
  const limit = parseLimit(req.query.limit);
  if (limit === null) return error(res, 400, 'Invalid music limit');
  try {
    const result = await pool.query(`SELECT ${fields} FROM public.basubasa_music_tracks
      WHERE ${active} AND featured_rank IS NOT NULL
      ORDER BY featured_rank, title, id LIMIT $1`, [limit]);
    return res.json({ success: true, tracks: result.rows.map(shape) });
  } catch (e) { return handleDbError(res, e); }
});
router.get('/tracks/:id', async (req, res) => {
  if (!validTrackId(req.params.id)) return error(res, 400, 'Invalid track ID');
  try {
    const result = await pool.query(`SELECT ${fields} FROM public.basubasa_music_tracks
      WHERE id=$1 AND ${active}`, [req.params.id]);
    if (!result.rowCount) return error(res, 404, 'Track not found');
    return res.json({ success: true, track: shape(result.rows[0]) });
  } catch (e) { return handleDbError(res, e); }
});
// Private R2 proxy. Only verified/licensed previews are served, with bounded ranges.
// All requests re-check the license; no signed R2 URLs or storage keys leave the backend.
router.get('/tracks/:id/preview', requireAuth, async (req, res) => {
  if (!validTrackId(req.params.id)) return error(res, 400, 'Invalid track ID');
  try {
    const result = await pool.query(`SELECT preview_object_key FROM public.basubasa_music_tracks
      WHERE id=$1 AND ${active}`, [req.params.id]);
    if (!result.rowCount) return error(res, 404, 'Track not available');
    const key = result.rows[0].preview_object_key;
    if (!isPrivateMusicKey(key, 'preview')) return error(res, 503, 'Preview unavailable');
    const r2 = require('../services/r2Storage');
    const metadata = await r2.headObject({ kind: 'reels', key });
    const size = Number(metadata.ContentLength);
    if (!Number.isSafeInteger(size) || size > MAX_PREVIEW_BYTES) {
      return error(res, 503, 'Preview unavailable');
    }
    const range = planPreviewRange(req.headers.range, size);
    if (!range) return error(res, 416, 'Invalid preview range');
    const mime = key.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg';
    res.set({
      'Accept-Ranges': 'bytes', 'Content-Type': mime,
      'Content-Range': `bytes ${range.start}-${range.end}/${range.size}`,
      'Content-Length': String(range.length),
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
    });
    res.status(206);
    if (req.method === 'HEAD') return res.end();
    const object = await r2.getObjectStream({
      kind: 'reels', key, range: `bytes=${range.start}-${range.end}`
    });
    const body = object.Body;
    if (!body || typeof body.pipe !== 'function') throw new Error('Audio stream unavailable');
    body.on('error', () => res.destroy());
    res.on('close', () => { if (!res.writableEnded) body.destroy(); });
    return body.pipe(res);
  } catch (e) {
    logFailureSafely('api.route','Music preview unavailable:', e.name || 'error');
    if (res.headersSent) return res.destroy();
    return error(res, 503, 'Preview unavailable');
  }
});
module.exports = router;
