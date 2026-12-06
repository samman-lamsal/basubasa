"use strict";
// Stage 2G isolated R2 shim: NO cloud network or presigned URL generation.
for (const [key,value] of Object.entries({
    NODE_ENV:"test", DB_NAME:"socialapp_test", DB_HOST:"/var/run/postgresql",
    BASUBASA_R2_FIRST:"0", BASUBASA_PUBLIC_R2_DELIVERY:"0"
})) {
    if (process.env[key] !== value) throw new Error("Unsafe Stage2G mock config: "+key);
}
if (process.env.R2_ACCESS_KEY_ID || process.env.R2_SECRET_ACCESS_KEY) {
    throw new Error("Cloud credentials must not be present in Stage2G tests");
}
const {Readable} = require("node:stream");
const r2 = require("../services/r2Storage");
const LARGE_ID="f2f2f2f2-12ab-4def-8abc-0123456789ab";
const sizeFor = key => key.endsWith(".mp4") ? 3*1024*1024+123 :
    key.endsWith(`${LARGE_ID}.webp`) ? 2*1024*1024+123 : 1024;
const validate = ({kind,key}) => {
    const valid = kind === "reels" ? key.startsWith("reels/") :
        kind === "images" && (key.startsWith("posts/images/") || key.startsWith("avatars/"));
    if (!valid) throw new Error("Mock R2 bucket mismatch");
};
r2.headObject = async ({kind,key}) => {
    validate({kind,key});
    return {ContentLength:sizeFor(key)};
};
r2.getObjectStream = async ({kind,key,range}) => {
    validate({kind,key});
    const found=/^bytes=(\d+)-(\d+)$/.exec(range);
    if (!found) throw new Error("Missing bounded range");
    const start=Number(found[1]), end=Number(found[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end < start || end >= sizeFor(key) ||
        end-start+1 > (key.endsWith(".mp4") ? 1024*1024 : 10_000_000)) {
        throw new Error("Invalid R2 mock stream request");
    }
    const buffer=Buffer.alloc(end-start+1,key.endsWith(".mp4") ? 0x56 : 0x49);
    return {Body:Readable.from([buffer]),ContentLength:buffer.length};
};
r2.createSignedReadUrl = async () => {
    throw new Error("Stage2G must never generate a presigned owner preview URL");
};
console.log("STAGE2G MOCK R2 READY: NO CLOUD REQUESTS OR PRESIGNED URLS");
