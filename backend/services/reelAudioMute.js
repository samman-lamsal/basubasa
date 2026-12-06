'use strict';

// A pure, private offline render step. No media is published here. A future
// worker must verify copyright decisions and media ownership, atomically swap
// media references and revoke old delivery before marking the case "muted".
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const MAX_BYTES = 50_000_000;

async function verifyVideoOnly(file) {
    const {stdout} = await run('ffprobe', [
        '-v','error','-show_entries','stream=codec_type',
        '-of','json',file
    ],{timeout:20_000,maxBuffer:1024*1024});
    const streams=JSON.parse(stdout).streams;
    if (!Array.isArray(streams) || !streams.some(s=>s.codec_type==='video') ||
        streams.some(s=>s.codec_type==='audio')) throw new Error('Audio removal verification failed');
}

async function renderMutedReel(inputPath,outputPath) {
    if (typeof inputPath!=='string' || typeof outputPath!=='string' ||
        !path.isAbsolute(inputPath) || !path.isAbsolute(outputPath) ||
        !inputPath.endsWith('.mp4') || !outputPath.endsWith('.mp4') ||
        path.resolve(inputPath) === path.resolve(outputPath)) {
        throw new Error('Invalid private MP4 paths');
    }
    const inputStat=await fs.lstat(inputPath);
    if (!inputStat.isFile() || inputStat.isSymbolicLink() || inputStat.size<1 || inputStat.size>=MAX_BYTES)
        throw new Error('Input must be a private video under 50 MB');
    const parent=await fs.realpath(path.dirname(outputPath));
    if (parent !== path.dirname(outputPath)) throw new Error('Output directory is not canonical');
    // Fail closed rather than overwriting another media file.
    const fd=await fs.open(outputPath,'wx',0o600);
    await fd.close();
    let ok=false;
    try {
        await run('ffmpeg',[
            '-hide_banner','-loglevel','error','-nostdin','-y','-i',inputPath,
            '-map','0:v:0','-c:v','copy','-an','-movflags','+faststart',outputPath
        ],{timeout:120_000,maxBuffer:1024*1024});
        await verifyVideoOnly(outputPath);
        const stat=await fs.stat(outputPath);
        if (!stat.size || stat.size>=MAX_BYTES)throw new Error('Muted video exceeds 50 MB');
        ok=true;
        return {bytes:stat.size,audioRemoved:true};
    } finally {
        if(!ok) await fs.unlink(outputPath).catch(()=>{});
    }
}
module.exports={renderMutedReel,verifyVideoOnly,MAX_BYTES};
