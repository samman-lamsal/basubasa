'use strict';

const { canOfferTrack, validTrackId } = require('./musicPolicy');
const MAX_TRACK_BYTES = 25_000_000;
const MAX_PREVIEW_BYTES = 3_000_000;
const MAX_CLIP_MS = 60000;

function parsePositiveInt(raw, min, max) {
    if (typeof raw !== 'string' || !/^(0|[1-9]\d{0,8})$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

function parseReelMusicSelection(fields, reelDurationMs, enabled) {
    const names = ['musicTrackId', 'musicStartMs', 'musicDurationMs', 'musicVolume', 'originalVolume'];
    const supplied = names.some(name => fields[name] !== undefined);
    if (!supplied) return { selection: null };
    if (!enabled) return { error: 'Reel music is not available' };
    if (!validTrackId(fields.musicTrackId)) return { error: 'Invalid music track ID' };
    const startMs = parsePositiveInt(fields.musicStartMs, 0, 3_600_000);
    const durationMs = parsePositiveInt(fields.musicDurationMs, 1000, MAX_CLIP_MS);
    const musicVolume = fields.musicVolume === undefined ? 100 : parsePositiveInt(fields.musicVolume, 0, 100);
    const originalVolume = fields.originalVolume === undefined ? 60 : parsePositiveInt(fields.originalVolume, 0, 100);
    if (startMs === null || durationMs === null || musicVolume === null || originalVolume === null ||
        !Number.isInteger(reelDurationMs) || durationMs > reelDurationMs) {
        return { error: 'Invalid music clip or volume settings' };
    }
    return { selection: {
        trackId: fields.musicTrackId, startMs, durationMs, musicVolume, originalVolume
    } };
}

function validateLicensedTrack(row, selection, now = new Date()) {
    if (!canOfferTrack(row, now)) return false;
    if (!isPrivateMusicKey(row.audio_object_key, 'audio')) return false;
    if (!isPrivateMusicKey(row.preview_object_key, 'preview')) return false;
    return selection.startMs + selection.durationMs <= row.duration_ms;
}

// Restrict all audio reads to music-only subfolders within the private reels R2 bucket.
function isPrivateMusicKey(key, type) {
    if (typeof key !== 'string' || key.length > 512) return false;
    const prefix = type === 'preview' ? 'music/previews/' : 'music/tracks/';
    return key.startsWith(prefix) &&
        /^music\/(tracks|previews)\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.(mp3|m4a)$/.test(key) &&
        !key.includes('..');
}

async function lookupLicensedTrack(client, selection, lock = false) {
    const result = await client.query(
        `SELECT * FROM public.basubasa_music_tracks WHERE id=$1 ${lock ? 'FOR SHARE' : ''}`,
        [selection.trackId]
    );
    const track = result.rows[0];
    if (!validateLicensedTrack(track, selection)) return null;
    return track;
}

module.exports = {
    MAX_TRACK_BYTES, MAX_PREVIEW_BYTES, MAX_CLIP_MS,
    parseReelMusicSelection, validateLicensedTrack, isPrivateMusicKey, lookupLicensedTrack
};
