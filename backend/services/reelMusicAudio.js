'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { MAX_TRACK_BYTES, isPrivateMusicKey } = require('./reelMusicSelection');

async function downloadPrivateTrack(track, destination, selection) {
    if (!isPrivateMusicKey(track.audio_object_key, 'audio')) throw new Error('Unsafe music key');
    // Config loads only for an actual request; tests and disabled features need no R2 credentials.
    const r2 = require('./r2Storage');
    const head = await r2.headObject({ kind: 'reels', key: track.audio_object_key });
    const expected = Number(head.ContentLength);
    if (!Number.isSafeInteger(expected) || expected < 100 || expected > MAX_TRACK_BYTES) {
        throw new Error('Music object exceeds configured limits');
    }
    const response = await r2.getObjectStream({
        kind: 'reels', key: track.audio_object_key, range: `bytes=0-${expected - 1}`
    });
    let count = 0;
    const limiter = new Transform({
        transform(chunk, encoding, cb) {
            count += chunk.length;
            if (count > expected || count > MAX_TRACK_BYTES) cb(new Error('Music stream too large'));
            else cb(null, chunk);
        }
    });
    try {
        await pipeline(response.Body, limiter, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
        if (count !== expected) throw new Error('Incomplete private music object');
        // Even verified catalog entries must have a genuine audio stream.
        const { stdout } = await execFileAsync('ffprobe', [
            '-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', destination
        ], { timeout: 20000, maxBuffer: 1024 * 1024 });
        const details = JSON.parse(stdout);
        if (!details.streams?.some(s => s.codec_type === 'audio') ||
            !Number.isFinite(Number(details.format?.duration)) || Number(details.format.duration) <= 0 ||
            Number(details.format.duration) * 1000 + 150 < selection.startMs + selection.durationMs) {
            throw new Error('Invalid licensed audio object');
        }
    } catch (error) {
        await fsp.unlink(destination).catch(() => {});
        throw error;
    }
}

function reelMusicFilter(hasOriginalAudio, selection) {
    const musicGain = selection.musicVolume / 100;
    const originalGain = selection.originalVolume / 100;
    // Delimit float values produced only by bounded integer parsing.
    const track = `[1:a:0]volume=${musicGain},atrim=duration=${selection.durationMs / 1000},asetpts=PTS-STARTPTS[music]`;
    if (hasOriginalAudio) {
        return `${track};[0:a:0]volume=${originalGain},asetpts=PTS-STARTPTS[original];` +
            '[original][music]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout]';
    }
    return `${track};[music]apad[aout]`;
}

function musicTranscodeInputArgs(selection, audioPath, hasOriginalAudio) {
    // Always do seek/trimming against the private music input, never client-supplied ffmpeg expressions.
    return {
        inputArgs: [ '-ss', String(selection.startMs / 1000), '-i', audioPath ],
        mappingArgs: [ '-map', '0:v:0', '-filter_complex', reelMusicFilter(hasOriginalAudio, selection), '-map', '[aout]' ]
    };
}

module.exports = { downloadPrivateTrack, reelMusicFilter, musicTranscodeInputArgs };
