"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');

// Basubasa Stage3G2B: dark-launch, R2-only Story video reservation/upload.
// Upload is NOT a publication event. Every clip requires independent review.
const express = require("express");
const multer = require("multer");
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const rightsReviewTransaction = require("../services/rightsReviewTransaction");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const {limitAccountUpload} = require("../middleware/accountUploadLimiter");
const {uploadVerified,cleanupUnreferenced} = require("../services/r2FirstMedia");
const attestedStoryVideoRoute = require("../services/r2AttestedStoryVideoRouteReview");
const { requireSignedVideoWorker } = require("../services/r2VideoHttpWorkerPortReview");

const router = express.Router();
const execFileAsync = promisify(execFile);
const IS_TEST = process.env.NODE_ENV === "test";
const ROOT = IS_TEST
    ? (process.env.BASUBASA_TEST_STORY_VIDEO_ROOT || "/var/tmp/basubasa-story-video-test")
    : "/var/tmp/basubasa-story-videos";
const RAW_DIR = path.join(ROOT,"raw");
const OUT_DIR = path.join(ROOT,"normalized");
const MAX_RAW = 100 * 1024 * 1024;
const MAX_OUTPUT = 25 * 1024 * 1024;
const MAX_DURATION = 30;
let busy = false;
const signedAdmission = Symbol('signedStoryUploadAdmission');
const legacyUploadLimit = limitAccountUpload("reel");

async function admitUpload(req,res,next) {
  if (!attestedStoryVideoRoute.isEnabledFor({cloudFirst:true,
      accountId:req.user.id,accountType:req.user.accountType})) {
    return legacyUploadLimit(req,res,next);
  }
  try {
    const worker = requireSignedVideoWorker(req);
    const allowed = await worker.admitStoryUpload({id:req.user.id,
      accountType:req.user.accountType,sessionId:req.user.sessionId,
      authVersion:req.user.authVersion});
    if (allowed !== true) {
      res.set('Retry-After','3600');
      return res.status(429).json({success:false,error:'Story video upload quota reached'});
    }
    req[signedAdmission] = true;
    next();
  } catch (error) {
    logFailureSafely('api.route',error);
    return res.status(503).json({success:false,error:'Story video upload temporarily unavailable'});
  }
}

const disk = multer.diskStorage({
  destination(req,file,cb){cb(null,RAW_DIR)},
  filename(req,file,cb){cb(null,`${crypto.randomUUID()}.upload`)}
});
const uploader = multer({
  storage:disk,
  limits:{fileSize:MAX_RAW,files:1,fields:2,parts:3},
  fileFilter(req,file,cb){
    // This is only a preliminary MIME filter; ffprobe decodes actual content.
    if(!["video/mp4","video/quicktime"].includes(file.mimetype))
      return cb(new Error("UNSUPPORTED_MEDIA_TYPE"));
    cb(null,true);
  }
});

router.use((req,res,next)=>{
  res.set({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Vary":"Authorization"});
  if(process.env.BASUBASA_STORIES_ENABLED!=="1" ||
     process.env.BASUBASA_STORY_MEDIA_REVIEW_ENABLED!=="1" ||
     process.env.BASUBASA_STORY_VIDEO_UPLOAD_ENABLED!=="1")
    return res.status(404).json({success:false,error:"API endpoint not found"});
  next();
});
router.use(requireAuth);
router.use((req,res,next)=>req.user.accountType === "normal" ? next() :
  res.status(403).json({success:false,error:"Normal account required"}));

async function verifyAccountAndQuota(userId,client){
  const owner=await client.query(`SELECT id FROM public.accounts WHERE id=$1
    AND account_type='normal' AND status='active'
    AND (suspended_until IS NULL OR suspended_until<=NOW()) FOR UPDATE`,[userId]);
  if(!owner.rowCount) return false;
  // Limits both pending and approved uploads that have not yet become a Story.
  const recent=await client.query(`SELECT COUNT(*)::int AS n FROM public.media_assets m
    WHERE m.owner_account_id=$1 AND m.purpose='story'
      AND m.media_type='video' AND m.created_at>NOW()-INTERVAL '24 hours'
      AND m.deleted_at IS NULL`,[userId]);
  return recent.rows[0].n < 10;
}

async function probeVideo(filePath){
  const {stdout}=await execFileAsync("ffprobe",[
    "-v","error","-show_entries","format=duration:stream=codec_type,width,height,codec_name",
    "-of","json",filePath
  ],{timeout:30000,maxBuffer:1048576});
  const value=JSON.parse(stdout);
  const v=(value.streams||[]).find(s=>s.codec_type==="video");
  const duration=Number(value.format?.duration);
  if(!v || !Number.isFinite(duration) || duration<=0 ||
      !Number.isInteger(v.width) || !Number.isInteger(v.height) ||
      v.width<16 || v.height<16 || v.width*v.height>8300000)
    throw Error("INVALID_VIDEO");
  return {duration,width:v.width,height:v.height,codec:v.codec_name};
}
async function normalizeVideo(input,output){
  await execFileAsync("ffmpeg",[
    "-hide_banner","-loglevel","error","-nostdin","-y",
    "-i",input,"-t",String(MAX_DURATION),
    "-map","0:v:0","-map","0:a:0?",
    "-vf","scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black,fps=30,format=yuv420p",
    "-c:v","libx264","-preset","veryfast","-profile:v","high",
    "-b:v","2500k","-maxrate","3000k","-bufsize","6000k",
    "-c:a","aac","-b:a","96k","-ar","48000","-ac","2",
    "-movflags","+faststart","-threads","1",output
  ],{timeout:180000,maxBuffer:4194304});
}

router.post("/upload",requireUnrestricted,admitUpload,
  (req,res,next)=>{
    if(busy){res.set("Retry-After","10");return res.status(503).json({success:false,error:"Video processor busy"});}
    busy=true;req.storyProcessorAcquired=true;next();
  },
  async (req,res,next)=>{
    try {await fs.mkdir(RAW_DIR,{recursive:true,mode:0o700});
         await fs.mkdir(OUT_DIR,{recursive:true,mode:0o700});next();}
    catch(e){next(e);}
  },
  uploader.single("video"),
  async (req,res)=>{
    const raw=req.file?.path || null;
    const id=crypto.randomUUID();
    const key=`reels/videos/${id}.mp4`;
    const output=path.join(OUT_DIR,`${id}.mp4`);
    let uploaded=false,committed=false,intentCreated=false;
    let intentReconciled=false,cleanupDeferred=false;
    // A response after a possible R2 write must not race the durable intent
    // transition. Never claim remote absence; leave the object key reserved.
    async function settleUncommittedUpload(){
      if(intentCreated&&!committed&&!intentReconciled){
        const result=await pool.query(`UPDATE public.story_video_upload_intents
          SET status='needs_reconciliation',updated_at=NOW()
          WHERE media_id=$1 AND object_key=$2 AND status='uploading'
          RETURNING media_id`,[id,key]);
        if(result.rowCount!==1)throw Error('STORY_UPLOAD_INTENT_RECONCILIATION_FAILED');
        intentReconciled=true;
      }
      if(uploaded&&!committed&&!cleanupDeferred){
        // This helper is hard-fenced: only deferred reconciliation, never R2 delete.
        // Complete it before responding so the outcome is observable immediately.
        cleanupDeferred=true;
        await cleanupUnreferenced([{mediaId:id,kind:'reels',key}]);
      }
    }
    try{
      if(!raw) return res.status(400).json({success:false,error:"Video required"});
      if(Object.keys(req.body||{}).length !== 0)
        return res.status(400).json({success:false,error:"Unexpected upload fields"});
      let initial;
      try{initial=await probeVideo(raw)}catch{return res.status(422).json({success:false,error:"Invalid video"});}
      // Strict limit: reject rather than silently truncate an oversized Story.
      if(initial.duration>MAX_DURATION+0.05)
        return res.status(422).json({success:false,error:"Story must be 30 seconds or less"});
      // Protect CPU and storage before expensive transcode.
      if (req[signedAdmission] !== true) {
        const preflight=await rightsReviewTransaction(pool,async client=>{
          const allowed=await verifyAccountAndQuota(req.user.id,client);
          return {abort:true,allowed}; // read-only preflight
        },'abort');
        const allowed=preflight.allowed;
        if(!allowed)return res.status(429).json({success:false,error:"Story video upload quota reached"});
      }
      try{await normalizeVideo(raw,output)}catch(error){
        logFailureSafely('api.route',error);
        return res.status(422).json({success:false,error:"Could not process video"});
      }
      const processed=await probeVideo(output);
      const stat=await fs.stat(output);
      const durationMs=Math.round(processed.duration*1000);
      if(processed.codec!=="h264" || processed.width!==720 || processed.height!==1280 ||
        durationMs<1 || durationMs>30000 || stat.size<100 || stat.size>=MAX_OUTPUT)
        return res.status(422).json({success:false,error:"Processed video does not meet Story limits"});
      // REVIEW-ONLY alternate Story-video writer. The source release latch is
      // CLOSED: no environment variable can enter this branch. Keep the
      // legacy upload-intent route intact until both journals, R2 identity,
      // database grants, HTTP tests and rollout have separate acceptance.
      if (attestedStoryVideoRoute.isEnabledFor({
        cloudFirst:true,accountId:req.user.id,accountType:req.user.accountType
      })) {
        try {
          // Privileged journal coordination is supplied only by a verified
          // dedicated video worker. Never send the web pool to this adapter.
          const videoWorker = requireSignedVideoWorker(req);
          const attached=await videoWorker.attachStory({
            principal:{id:req.user.id,accountType:req.user.accountType,
              sessionId:req.user.sessionId,authVersion:req.user.authVersion},
            mediaId:id,outputPath:output,sizeBytes:stat.size,
            processedProbe:processed,durationMs
          });
          // The coordinator has already atomically inserted media/duration and
          // committed BOTH intent states; never execute legacy INSERT/PUT.
          committed=true;
          return res.status(201).json({success:true,media:{id,type:"video",
            mimeType:"video/mp4",durationMs,width:720,height:1280,
            reviewStatus:"pending",requiresApproval:true}});
        } catch(error) {
          // Unknown PUT/HEAD outcomes must NOT be retried, overwritten or
          // physically deleted by this request. Both journals retain evidence.
          if(error?.code==="R2_UPLOAD_RECONCILIATION_REQUIRED") {
            return res.status(409).json({success:false,
              code:"R2_UPLOAD_RECONCILIATION_REQUIRED",
              error:"Upload outcome uncertain; do not retry. Contact support."});
          }
          throw error;
        }
      }
      // Durable intent is committed BEFORE R2 upload. A crash cannot create an
      // untraceable new Story video object after this point.
      await pool.query(`INSERT INTO public.story_video_upload_intents(
          media_id,owner_account_id,object_key,status)
          VALUES($1,$2,$3,'uploading')`,[id,req.user.id,key]);
      intentCreated=true;
      await uploadVerified({kind:"reels",key,filePath:output,contentType:"video/mp4"});
      uploaded=true;
      try {
        await accountWriterTransaction(pool,[req.user.id],async client=>{
          // The account and its session are locked/rechecked by the shared
          // owner before this work and again immediately before COMMIT.
          if(!await verifyAccountAndQuota(req.user.id,client)){
            const refusal=new Error('Story video upload quota or account status changed');
            refusal.code='STORY_UPLOAD_ACCOUNT_OR_QUOTA_DENIED';
            throw refusal;
          }
          await client.query(`INSERT INTO public.media_assets(
              id,owner_account_id,storage_provider,object_key,media_type,purpose,
              mime_type,size_bytes,width,height,status,public_delivery_status)
            VALUES($1,$2,'r2',$3,'video','story','video/mp4',$4,720,1280,'ready','pending')`,
            [id,req.user.id,key,stat.size]);
          await client.query(`INSERT INTO public.story_video_uploads(media_id,owner_account_id,duration_ms,width,height)
            VALUES($1,$2,$3,720,1280)`,[id,req.user.id,durationMs]);
          const intentUpdate=await client.query(`UPDATE public.story_video_upload_intents
            SET status='committed',updated_at=NOW()
            WHERE media_id=$1 AND object_key=$2 AND status='uploading'
            RETURNING media_id`,[id,key]);
          if(intentUpdate.rowCount!==1)throw Error('STORY_UPLOAD_INTENT_MISMATCH');
        },{user:req.user,accountType:'normal'});
        committed=true;
      }catch(error){
        if(error.code==='STORY_UPLOAD_ACCOUNT_OR_QUOTA_DENIED' ||
           error.code==='SOCIAL_AUTHORIZATION_DENIED'){
          await settleUncommittedUpload();
          const sessionDenied=error.code==='SOCIAL_AUTHORIZATION_DENIED';
          return res.status(sessionDenied?401:429).json({success:false,
            error:sessionDenied?'Session no longer valid':'Story video upload quota reached'});
        }
        throw error;
      }
      return res.status(201).json({success:true,media:{id,type:"video",mimeType:"video/mp4",
        durationMs,width:720,height:1280,reviewStatus:"pending",requiresApproval:true}});
    }catch(error){
      // Shared transaction owners already clean up/destroy failed connections.
      // Complete the durable status transition before the HTTP error response.
      // If PostgreSQL is unavailable, the lingering 'uploading' record must be
      // reconciled by the existing read-only recovery inspector, not retried.
      try{await settleUncommittedUpload();}
      catch(recoveryError){logFailureSafely('api.route',recoveryError);}
      if (error?.code === 'R2_UPLOAD_RECONCILIATION_REQUIRED' ||
          intentCreated || uploaded) {
        // A reserved Story key may have been written even if PutObject or
        // COMMIT lost the acknowledgement. A transient-503 response would
        // encourage a new-key retry and leave another private orphan.
        console.warn('Story video R2 outcome requires reconciliation');
        return res.status(409).json({success:false,
          code:'R2_UPLOAD_RECONCILIATION_REQUIRED',
          error:'Upload outcome needs review; do not retry automatically'});
      }
      logFailureSafely('api.route',"Story video upload failed",error.code||error.name);
      return res.status(503).json({success:false,error:"Story video upload temporarily unavailable"});
    }finally{
      await Promise.all([raw&&fs.unlink(raw).catch(()=>{}),fs.unlink(output).catch(()=>{})]);
      // Covers failures before a response could be prepared (for example,
      // a transient PostgreSQL error while transitioning the intent).
      if((intentCreated&&!committed&&!intentReconciled)||
         (uploaded&&!committed&&!cleanupDeferred)){
        try{await settleUncommittedUpload();}
        catch(error){logFailureSafely('api.route',error);}
      }
      req.storyProcessorAcquired=false;busy=false;
    }
  }
);
router.use(async(error,req,res,next)=>{
  if(req.file?.path)await fs.unlink(req.file.path).catch(()=>{});
  if(req.storyProcessorAcquired){req.storyProcessorAcquired=false;busy=false;}
  if(error instanceof multer.MulterError) return res.status(error.code==="LIMIT_FILE_SIZE"?413:400)
    .json({success:false,error:"Invalid Story upload"});
  if(error) return res.status(400).json({success:false,error:"Invalid Story upload"});
  next();
});
module.exports=router;
