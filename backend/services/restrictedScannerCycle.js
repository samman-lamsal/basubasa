"use strict";
const {createRestrictedScannerDatabase}=require("./restrictedScannerDatabase");
const {createLocalRestrictedModerationLifecycle}=require("../../review_proposals/r2RestrictedModerationLifecycle_REVIEW_ONLY.cjs");
const {runModerationCycle}=require("./mediaSafetyCycle");
const ports=new WeakSet();
function assertStaging(){
 if(!["test","staging"].includes(process.env.NODE_ENV)||
    process.env.BASUBASA_DISPOSABLE_SCANNER_ACCEPTANCE!=="YES"){
  const e=new Error("Disposable scanner acceptance is disabled");e.code="ScannerStagingDisabled";throw e;
 }
}
function createRestrictedScannerCycle({moderationPool,scannerReceiptPool,webPool,login,r2,imageModeration,videoScan}={}){
 assertStaging();
 if(!moderationPool||!scannerReceiptPool||!webPool||
    new Set([moderationPool,scannerReceiptPool,webPool]).size!==3||
    typeof imageModeration!=="function"||typeof videoScan!=="function")
  throw new TypeError("Separate pools and explicit scanner implementations required");
 const db=createRestrictedScannerDatabase({pool:moderationPool,login,database:"basubasa_moderation_scratch"});
 const lifecycle=createLocalRestrictedModerationLifecycle({db,scannerReceiptPool,webPool,r2,imageModeration,videoScan,executionScope:"disposable-staging"});
 let running=false;
 const port=Object.freeze({async run({logger=console}={}){
  assertStaging();if(running){const e=new Error("Scanner cycle already running");e.code="ModerationCycleAlreadyRunning";throw e;}
  running=true;
  const runOne=async kind=>{
   assertStaging();const r=await lifecycle.runOne(kind);
   if(!r||!["empty","clear","review","deferred"].includes(r.status)){
    const e=new Error("Scanner attempt failed");e.code="RestrictedScannerAttemptFailed";throw e;
   }
  };
  try{return await runModerationCycle({imageRunOne:()=>runOne("image"),videoRunOne:()=>runOne("video"),logger});}
  finally{running=false;}
 }});
 ports.add(port);return port;
}
module.exports={createRestrictedScannerCycle,isRestrictedScannerCycle:p=>ports.has(p)};
