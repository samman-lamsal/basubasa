"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { planPrivateRange, InvalidMediaRange } = require("../services/privateR2Range");
const MiB = 1024 * 1024;
function plan(mimeType, size, rangeHeader) {
    return planPrivateRange({ mimeType, size, rangeHeader });
}
test("Stage 2F: 2.5 MiB private image is returned fully, not silently truncated", () => {
    const size = 2 * MiB + 123;
    const range = plan("image/webp", size);
    assert.deepEqual(range, { start:0, end:size-1, length:size, partial:false, contentRange:null });
});
test("Stage 2F: explicit private image ranges and suffixes work", () => {
    const size = 2 * MiB + 123;
    assert.deepEqual(plan("image/webp", size, "bytes=1048576-"),
        {start:MiB,end:size-1,length:size-MiB,partial:true,contentRange:`bytes ${MiB}-${size-1}/${size}`});
    assert.equal(plan("image/webp", size, "bytes=-100").length,100);
    assert.equal(plan("image/webp", size, "bytes=0-99").length,100);
});
test("Stage 2F: private video remains bounded to 1 MiB per authorization", () => {
    const size=3*MiB+123;
    const start=plan("video/mp4",size);
    assert.equal(start.partial,true);
    assert.equal(start.length,MiB);
    assert.equal(start.contentRange,`bytes 0-${MiB-1}/${size}`);
    const seek=plan("video/mp4",size,"bytes=1048576-");
    assert.equal(seek.start,MiB);
    assert.equal(seek.end,2*MiB-1);
    assert.equal(seek.length,MiB);
    assert.equal(plan("video/mp4",size,"bytes=1048576-1048576").length,1);
});
test("Stage 2F: malformed/unsatisfiable ranges fail closed", () => {
    const size=2*MiB+123;
    for (const value of ["bytes=", "bytes=2-1", "bytes=0-1,2-3", "items=0-5", "bytes=-0", "bytes=99999999999999999-", `bytes=${size}-`, "bytes=0-9999999999999999999"]) {
        assert.throws(() => plan("video/mp4",size,value),InvalidMediaRange,value);
    }
});
