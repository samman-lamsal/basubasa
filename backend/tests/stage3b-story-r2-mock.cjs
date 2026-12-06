"use strict";
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",BASUBASA_R2_FIRST:"0",BASUBASA_PUBLIC_R2_DELIVERY:"0"})){
  if(process.env[k]!==v)throw Error("Unsafe Stage3B R2 mock environment: "+k);
}
if(process.env.R2_ACCESS_KEY_ID||process.env.R2_SECRET_ACCESS_KEY)throw Error("Cloud credentials forbidden");
const {Readable}=require("node:stream");
const r2=require("../services/r2Storage");
const SIZE=2621440;
r2.headObject=async ({kind,key})=>{
  if(kind!=="images"||!/^posts\/images\/[0-9a-f-]{36}\.webp$/i.test(key)) throw Error("Unexpected R2 key");
  return {ContentLength:SIZE};
};
r2.getObjectStream=async ({kind,key,range})=>{
  if(kind!=="images"||!/^posts\/images\/[0-9a-f-]{36}\.webp$/i.test(key)) throw Error("Unexpected R2 key");
  const match=/^bytes=(\d+)-(\d+)$/.exec(range||"");
  if(!match||Number(match[2])>=SIZE||Number(match[2])<Number(match[1]))throw Error("Invalid R2 range");
  return {Body:Readable.from([Buffer.alloc(Number(match[2])-Number(match[1])+1,0x49)])};
};
r2.createSignedReadUrl=async()=>{throw Error("Signed R2 URL forbidden");};
console.log("Stage3B: mocked R2 with no network");
