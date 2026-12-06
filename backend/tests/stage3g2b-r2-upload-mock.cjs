'use strict';
// Augments previously audited Stage3G2A mock; no external network allowed.
require('./stage3g2a-r2-mock.cjs');
const fs=require('node:fs/promises');
const r2=require('../services/r2Storage');
const saved=new Map();
const previousHead=r2.headObject;
r2.uploadFile=async ({kind,key,filePath,contentType})=>{
  if(kind!=='reels'||!/^reels\/videos\/[0-9a-f-]{36}\.mp4$/i.test(key)||contentType!=='video/mp4')
    throw Error('Unsafe mock video upload');
  const data=await fs.readFile(filePath);
  if(data.length<100||data.length>=25*1024*1024)throw Error('Invalid test upload bytes');
  saved.set(key,data.length);
  return {provider:'r2',key,sizeBytes:data.length};
};
r2.headObject=async ({kind,key})=>{
  if(kind==='reels'&&saved.has(key))return {ContentLength:saved.get(key),ContentType:'video/mp4'};
  return previousHead({kind,key});
};
r2.deleteObject=async ({kind,key})=>{
  if(kind!=='reels'||!saved.has(key))throw Error('Attempt to delete unknown R2 object');
  saved.delete(key);
};
console.log('STAGE3G2B MOCK R2: upload/head/delete isolated');
