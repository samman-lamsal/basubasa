"use strict";
// Pure mock: R2 never contacted; transferable signed URLs are forbidden.
for (const [key,value] of Object.entries({
    NODE_ENV:"test", DB_NAME:"socialapp_test", DB_HOST:"/var/run/postgresql",
    DB_USER:"samman", BASUBASA_R2_FIRST:"0", BASUBASA_PUBLIC_R2_DELIVERY:"0"
})) {
    if (process.env[key] !== value) throw Error("Unsafe Stage2H mock config: "+key);
}
if (process.env.R2_ACCESS_KEY_ID || process.env.R2_SECRET_ACCESS_KEY) {
    throw Error("Real R2 credentials forbidden");
}
const {Readable} = require("node:stream");
const r2 = require("../services/r2Storage");
const LARGE_ID="f3f3f3f3-12ab-4def-8abc-0123456789ab";
const sizeFor = key => key.endsWith(".mp4") ? 3*1024*1024+123 :
    key.endsWith(`${LARGE_ID}.webp`) ? 2*1024*1024+123 : 1024;
const validate = ({kind,key}) => {
    const valid = kind === "reels" ? key.startsWith("reels/") :
      kind === "images" && (key.startsWith("posts/images/") || key.startsWith("avatars/"));
    if (!valid) throw Error("Mock R2 bucket mismatch");
};
r2.headObject = async ({kind,key}) => {
    validate({kind,key});return {ContentLength:sizeFor(key)};
};
r2.getObjectStream = async ({kind,key,range}) => {
    validate({kind,key});
    const match=/^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) throw Error("Non-bounded R2 stream");
    const start=Number(match[1]), end=Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end < start || end >= sizeFor(key) ||
        end-start+1 > (key.endsWith(".mp4") ? 1024*1024 : 10_000_000)) {
        throw Error("Invalid mock stream range");
    }
    return {Body:Readable.from([Buffer.alloc(end-start+1,0x49)])};
};
r2.createSignedReadUrl = async () => {
    throw Error("STAGE2H SECURITY FAILURE: signed moderator preview URL requested");
};
console.log("STAGE2H MOCK R2 READY: NO NETWORK / NO PRESIGNED LINKS");
