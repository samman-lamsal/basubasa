"use strict";
// NEVER run with a non-disposable DB or cloud credentials. No R2 network calls.
if (process.env.NODE_ENV !== "test" ||
    process.env.DB_NAME !== "socialapp_test" ||
    process.env.DB_HOST !== "/var/run/postgresql" ||
    process.env.BASUBASA_R2_FIRST !== "0" ||
    process.env.BASUBASA_PUBLIC_R2_DELIVERY !== "0" ||
    process.env.R2_ACCESS_KEY_ID || process.env.R2_SECRET_ACCESS_KEY) {
    throw new Error("Unsafe R2 stream test environment");
}
const {Readable} = require("node:stream");
const r2 = require("../services/r2Storage");
const LARGE_IMAGE_ID = "f2f2f2f2-12ab-4def-8abc-0123456789ab";
const sizeFor = key => key.endsWith(".mp4") ? 3 * 1024 * 1024 + 123 : key.endsWith(LARGE_IMAGE_ID + ".webp") ? 2 * 1024 * 1024 + 123 : 1024;
r2.headObject = async ({kind,key}) => {
    if (!key.startsWith(kind === "reels" ? "reels/" : "posts/images/")) {
        throw new Error("Mock R2 bucket mismatch");
    }
    return {ContentLength:sizeFor(key)};
};
r2.getObjectStream = async ({kind,key,range}) => {
    if (!key.startsWith(kind === "reels" ? "reels/" : "posts/images/")) {
        throw new Error("Mock R2 bucket mismatch");
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) throw new Error("Missing bounded range");
    const from = Number(match[1]); const to = Number(match[2]);
    if (from < 0 || to < from || to >= sizeFor(key) || to-from >= (key.endsWith(".mp4") ? 1024*1024 : 10*1024*1024)) {
        throw new Error("Invalid mock R2 read size");
    }
    const data=Buffer.alloc(to-from+1, key.endsWith(".mp4") ? 0x56 : 0x49);
    return {Body:Readable.from([data]),ContentLength:data.length};
};
r2.createSignedReadUrl = async () => {throw new Error("Signed URL must not be issued in isolated R2 test")};
console.log("PRIVATE R2 TEST SHIM READY: NO R2 NETWORK ACCESS");
