"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const {labPublicDeliveryFlag}=require('../tools/integrated-evidence-review-20261029/application.cjs');
const {createSyntheticPublicStorage}=require('../tools/integrated-evidence-review-20261029/synthetic-public-storage.cjs');
const mediaId='00000000-0000-4000-8000-000000000001';
const synthetic=createSyntheticPublicStorage(mediaId).storage;

test('real public-media lab flag requires branded synthetic storage and A12 profile',()=>{
 assert.equal(labPublicDeliveryFlag({profile:'a12-candidate',publicMedia:true,syntheticStorage:synthetic}),'1');
 for(const options of [
  {profile:'baseline',publicMedia:true,syntheticStorage:synthetic},
  {profile:'a12-candidate',publicMedia:false,syntheticStorage:synthetic},
  {profile:'a12-candidate',publicMedia:true},
  {profile:'a12-candidate',publicMedia:true,syntheticStorage:{}},
  {profile:'a12-candidate',publicMedia:true,syntheticStorage:{...synthetic}},
  {profile:'a12-candidate',publicMedia:true,syntheticStorage:0},
  {profile:'publication-candidate',publicMedia:true,syntheticStorage:synthetic},
 ]) assert.equal(labPublicDeliveryFlag(options),'0');
});

test('lab helper never toggles the actual deployment process environment',()=>{
 const before=process.env.BASUBASA_PUBLIC_R2_DELIVERY;
 labPublicDeliveryFlag({profile:'a12-candidate',publicMedia:true,syntheticStorage:synthetic});
 assert.equal(process.env.BASUBASA_PUBLIC_R2_DELIVERY,before);
});
