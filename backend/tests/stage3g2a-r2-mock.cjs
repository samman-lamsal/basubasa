"use strict";
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",BASUBASA_PUBLIC_R2_DELIVERY:"0"})){
 if(process.env[k]!==v)throw Error("Unsafe Stage3G R2 mock: "+k);
}
if(process.env.R2_ACCESS_KEY_ID||process.env.R2_SECRET_ACCESS_KEY)throw Error("Real R2 credentials forbidden");
const {Readable}=require("node:stream");
const r2=require("../services/r2Storage");
const SIZES={images:2621440,reels:5242880};
function verify(kind,key){
 if(!Object.hasOwn(SIZES,kind))throw Error("Unexpected storage bucket");
 const regex=kind==="images"?/^posts\/images\/[0-9a-f-]{36}\.webp$/i:/^reels\/videos\/[0-9a-f-]{36}\.mp4$/i;
 if(!regex.test(key))throw Error("Unexpected R2 key");
 return SIZES[kind];
}
r2.headObject=async ({kind,key})=>({ContentLength:verify(kind,key),ContentType:kind==="reels"?"video/mp4":"image/webp"});
r2.getObjectStream=async ({kind,key,range})=>{
 const size=verify(kind,key);
 const match=/^bytes=(\d+)-(\d+)$/.exec(range||"");
 if(!match||Number(match[2])>=size||Number(match[2])<Number(match[1]))throw Error("Invalid R2 range");
 return {Body:Readable.from([Buffer.alloc(Number(match[2])-Number(match[1])+1,0x50)])};
};
r2.createSignedReadUrl=async()=>{throw Error("No signed R2 URLs in video Story tests");};
console.log("STAGE3G MOCK R2: NO EXTERNAL NETWORK");
