"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express = require("express");
const pool = require("../db");
const lifecycle = require('../services/storyLifecycleWriter');
const createRequest = require("../services/createRequestTransaction");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const r2 = require("../services/r2Storage");
const { InvalidMediaRange } = require("../services/privateR2Range");
const {serveVerifiedStoryMedia} = require("../services/verifiedStoryMedia");
const { UUID, visibleStory, listVisibleStories, attachableMediaSQL, attachableApprovedVideoSQL, VIDEO_PUBLISH } = require("../services/storyAccess");
const router = express.Router();
const MAX_ACTIVE_STORIES = 10;

// Dark-launch guard: never enabled implicitly by mounting the router.
router.use((req,res,next) => {
  res.set({"Cache-Control":"private, no-store, max-age=0","Vary":"Authorization","X-Content-Type-Options":"nosniff"});
  if(process.env.BASUBASA_STORIES_ENABLED !== "1") return res.status(404).json({success:false,error:"API endpoint not found"});
  next();
});
router.use(requireAuth);
router.use((req,res,next) => {
  if (req.user.accountType !== "normal") return res.status(403).json({success:false,error:"Normal account required"});
  next();
});
const missing = res => res.status(404).json({success:false,error:"Story not found"});
const data = row => ({
  id:row.id, accountId:row.account_id, caption:row.caption || "",
  createdAt:row.created_at, expiresAt:row.expires_at,
  durationMs:row.duration_ms || null,
  media:{id:row.media_id,type:row.media_type,mimeType:row.mime_type,url:`/api/stories/${row.id}/media`,requiresAuth:true,transport:"bearer-fetch"}
});

router.post("/",requireUnrestricted,async(req,res) => {
  const {mediaId,caption=""} = req.body || {};
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
      Object.keys(req.body).some(k => !['mediaId','caption'].includes(k))) {
    return res.status(422).json({success:false,error:"Unsupported Story fields"});
  }
  if (!UUID.test(mediaId || "") || typeof caption !== "string" || caption.length > 500) {
    return res.status(400).json({success:false,error:"Invalid Story media or caption"});
  }

 let rejection;
 const reject=(status,body)=>{rejection=Object.assign(new Error('Mutation rejected'),{status,body});throw rejection;};
 try {
  const request=createRequest.prepare(req,'story_create',[mediaId.toLowerCase(),caption]);
  const outcome=await createRequest.run(pool,[req.user.id],async client=>{
    if(lifecycle.isEnabled()) {
      const found=await client.query('SELECT media_type,public_delivery_status,public_delivery_approved_at FROM public.media_assets WHERE id=$1 AND owner_account_id=$2',[mediaId,req.user.id]);
      const m=found.rows[0];
      // TC14: a legacy image auto-clear flag must not admit pending media.
      if(!m || (m.media_type==='video'&&!VIDEO_PUBLISH) ||
        m.public_delivery_status!=='approved' || !m.public_delivery_approved_at)
        return reject(422,{success:false,error:'Story media unavailable'});
      const signed=await lifecycle.execute(client,req.user,'story_create',mediaId,null,caption);
      if(signed.status!==201)return reject(signed.status,signed.body);
      return signed.body;
    }
    const owner = await client.query(`SELECT id FROM public.accounts WHERE id=$1 AND
      account_type='normal' AND status='active' AND
      (suspended_until IS NULL OR suspended_until <= NOW()) FOR UPDATE`,[req.user.id]);
    if (!owner.rowCount) {return reject(403,{success:false,error:"Account unavailable"});}
    const count = await client.query(`SELECT COUNT(*)::int AS n FROM public.stories
      WHERE account_id=$1 AND deleted_at IS NULL AND expires_at > NOW()`,[req.user.id]);
    if (count.rows[0].n >= MAX_ACTIVE_STORIES) {return reject(429,{success:false,error:"Maximum 10 active Stories"});}
    let video = false;
    let duration = null;
    let media = await client.query(attachableMediaSQL,[mediaId,req.user.id]);
    if (!media.rowCount && VIDEO_PUBLISH) {
      media = await client.query(attachableApprovedVideoSQL,[mediaId,req.user.id]);
      if (media.rowCount) {video = true;duration = media.rows[0].duration_ms;}
    }
    if (!media.rowCount) {return reject(422,{success:false,error:"Story media is not approved or available"});}
    const result = await client.query(`INSERT INTO public.stories(account_id,media_id,caption,duration_ms)
      VALUES ($1,$2,$3,$4) RETURNING id,account_id,media_id,caption,created_at,expires_at,duration_ms`,
      [req.user.id,mediaId,caption,duration]);
    
    return {success:true,story:data({...result.rows[0],
      media_type:video?"video":"image",mime_type:video?"video/mp4":"image/webp"})};
    },{user:req.user,accountType:'normal'},request);
  return res.status(outcome.replayed ? 200 : 201).json(outcome);
 }catch(error){
  if(createRequest.respondError(res,error))return;
  if(error===rejection)return res.status(rejection.status).json(rejection.body);
  if(error.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
    if (error.code==='23505' || error.code==='23514') return res.status(409).json({success:false,error:"Story media already attached or unavailable"});
    logFailureSafely('api.route',"Story create error:",error.code || error.name);
    return res.status(503).json({success:false,error:"Story temporarily unavailable"});
  }
});

router.get("/users/:accountId",async(req,res)=>{
  if(!UUID.test(req.params.accountId))return missing(res);
  const requested = Number(req.query.limit ?? 20);
  if(!Number.isInteger(requested) || requested < 1 || requested > 30) return res.status(400).json({success:false,error:"Invalid limit"});
  let before=null;
  if(req.query.cursor !== undefined){
    if(typeof req.query.cursor !== "string" || !/^[a-zA-Z0-9_-]{1,180}$/.test(req.query.cursor)){
      return res.status(400).json({success:false,error:"Invalid cursor"});
    }
    try{
      before=JSON.parse(Buffer.from(req.query.cursor,"base64url").toString("utf8"));
      if(!before || typeof before.createdAt!=="string" || before.createdAt.length>40 ||
         !Number.isFinite(Date.parse(before.createdAt)) || !UUID.test(before.id)) throw Error("Invalid cursor");
    }catch{return res.status(400).json({success:false,error:"Invalid cursor"});}
  }
  try {
    const rows = await listVisibleStories(req.params.accountId,req.user.id,requested+1,before);
    const page = rows.slice(0,requested);
    const last=page[page.length-1];
    const nextCursor=rows.length>requested && last ? Buffer.from(JSON.stringify({createdAt:last.created_at_cursor,id:last.id}),"utf8").toString("base64url") : null;
    return res.json({success:true,stories:page.map(data),nextCursor});
  }catch(error){logFailureSafely('api.route',"Story list error:",error.code || error.name);return res.status(503).json({success:false,error:"Stories temporarily unavailable"});}
});

router.get("/:storyId",async(req,res)=>{
  if(!UUID.test(req.params.storyId))return missing(res);
  try {const row=await visibleStory(req.params.storyId,req.user.id);
    return row?res.json({success:true,story:data(row)}):missing(res);
  }catch(error){logFailureSafely('api.route',"Story read error:",error.code || error.name);return res.status(503).json({success:false,error:"Story temporarily unavailable"});}
});

router.post("/:storyId/view",async(req,res)=>{
  if(!UUID.test(req.params.storyId))return missing(res);
  try {
    const row=await visibleStory(req.params.storyId,req.user.id);
    if(!row)return missing(res);
    if(row.account_id !== req.user.id){
      const recorded=await accountWriterTransaction(pool,[req.user.id,row.account_id],async client=>{
        // Discovery above is only a hint. Never extend the locked account set if
        // ownership changed; recheck visibility/block/privacy after acquisition.
        const held=await client.query(`SELECT s.id FROM public.stories s
          JOIN public.media_assets m ON m.id=s.media_id AND m.owner_account_id=s.account_id
          WHERE s.id=$1 AND s.account_id=$2 AND s.deleted_at IS NULL
          AND s.expires_at>clock_timestamp() FOR SHARE OF s,m`,[row.id,row.account_id]);
        if(held.rowCount!==1)return false;
        const current=await visibleStory(row.id,req.user.id,client);
        if(!current || current.account_id!==row.account_id)return false;
        await client.query(`INSERT INTO public.story_views(story_id,viewer_account_id)
           SELECT $1::uuid,$2::uuid FROM public.stories WHERE id=$1 AND expires_at>clock_timestamp() AND deleted_at IS NULL
           ON CONFLICT (story_id,viewer_account_id) DO NOTHING`,[row.id,req.user.id]);
        const unexpired=await client.query('SELECT 1 FROM public.stories WHERE id=$1 AND expires_at>clock_timestamp() AND deleted_at IS NULL',[row.id]);
        if(unexpired.rowCount!==1)throw Object.assign(new Error('Story expired'),{code:'STORY_EXPIRED'});
        return true;
      },{user:req.user,accountType:'normal',allowRestricted:true});
      if(!recorded)return missing(res);
    }
    return res.json({success:true});
  } catch(error){logFailureSafely('api.route',"Story view error:",error.code || error.name);return res.status(503).json({success:false,error:"Story temporarily unavailable"});}
});

router.delete("/:storyId",requireUnrestricted,async(req,res)=>{
  if(!UUID.test(req.params.storyId))return missing(res);
  if(lifecycle.isEnabled())return lifecycle.respond(pool,req,res,'story_delete',req.params.storyId);
  try {const r=await accountWriterTransaction(pool,[req.user.id],client=>client.query(`UPDATE public.stories SET deleted_at=NOW()
      WHERE id=$1 AND account_id=$2 AND deleted_at IS NULL RETURNING id`,
      [req.params.storyId,req.user.id]),{user:req.user,accountType:'normal'});
    return r.rowCount?res.json({success:true,deleted:true}):missing(res);
  } catch(error){logFailureSafely('api.route',"Story delete error:",error.code || error.name);return res.status(503).json({success:false,error:"Story temporarily unavailable"});}
});

async function streamStory(req,res){
  res.set({"Cache-Control":"private, no-store, max-age=0, must-revalidate","CDN-Cache-Control":"no-store","Surrogate-Control":"no-store","Pragma":"no-cache","Vary":"Authorization","Referrer-Policy":"no-referrer","Accept-Ranges":"bytes",
      "Access-Control-Expose-Headers":"Content-Range, Accept-Ranges, Content-Length"});
  if(!UUID.test(req.params.storyId))return missing(res);
  try {
    return await serveVerifiedStoryMedia({req,res,pool,r2,notFound:missing,
      lookup:()=>visibleStory(req.params.storyId,req.user.id)});
  }catch(error){
    if(error instanceof InvalidMediaRange)return res.sendStatus(416);
    if(res.headersSent){res.destroy(error);return;}
    logFailureSafely('api.route',"Story R2 media error:",error.code || error.name);
    return res.status(503).json({success:false,error:"Story media temporarily unavailable"});
  }
}
router.get("/:storyId/media",streamStory);
router.head("/:storyId/media",streamStory);
module.exports = router;
