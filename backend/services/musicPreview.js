'use strict';
const MAX_CHUNK = 512_000;
function planPreviewRange(raw, size) {
    if (!Number.isSafeInteger(size) || size < 100 || size > 3_000_000) return null;
    let start = 0;
    let end = size - 1;
    if (raw !== undefined) {
        if (typeof raw !== 'string') return null;
        const match = /^bytes=(0|[1-9]\d{0,7})-(\d{0,7})?$/.exec(raw);
        if (!match) return null;
        start = Number(match[1]);
        if (match[2] !== undefined && match[2] !== '') end = Math.min(end, Number(match[2]));
    }
    if (start >= size || end < start) return null;
    end = Math.min(end, start + MAX_CHUNK - 1);
    return { start, end, length: end - start + 1, size };
}
module.exports = { planPreviewRange, MAX_CHUNK };
