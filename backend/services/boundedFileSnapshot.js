'use strict';

// The caller owns the open handle and must close it in finally. Never read an
// unbounded growing file after stat: allocate only the admitted size and probe
// one additional byte. The caller must hash these exact bytes before upload.
async function boundedFileSnapshot(handle, expectedBytes, maxBytes) {
    if (!handle || typeof handle.read !== 'function' ||
        !Number.isSafeInteger(expectedBytes) || expectedBytes < 1 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
        maxBytes > 100_000_000 || expectedBytes > maxBytes) {
        throw new TypeError('Invalid bounded file snapshot');
    }
    const bytes = Buffer.alloc(expectedBytes);
    let offset = 0;
    while (offset < expectedBytes) {
        const length = Math.min(64 * 1024, expectedBytes - offset);
        const result = await handle.read(bytes, offset, length, offset);
        const count = result?.bytesRead;
        if (!Number.isInteger(count) || count < 1 || count > length) {
            throw new Error('Upload source truncated or invalid read');
        }
        offset += count;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, expectedBytes);
    if (extra?.bytesRead !== 0) throw new Error('Upload source exceeds admitted size');
    return bytes;
}
module.exports = boundedFileSnapshot;
