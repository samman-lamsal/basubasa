"use strict";
const createRequest = require("../services/createRequestTransaction");
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express = require("express");
const pool = require("../db");
const lifecycle = require('../services/storyLifecycleWriter');
const accountWriterTransaction = require("../services/accountWriterTransaction");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const r2 = require("../services/r2Storage");
const {InvalidMediaRange} = require("../services/privateR2Range");
const {serveVerifiedStoryMedia} = require("../services/verifiedStoryMedia");
const {UUID,visibleStory,visibleHighlightStory,listVisibleHighlightStories} = require("../services/storyAccess");
const {visibleHighlight,listVisibleHighlights} = require("../services/highlightAccess");
const router = express.Router();
const notFound = res => res.status(404).json({success:false,error:"Highlight not found"});
const badTitle = title => typeof title !== "string" || title.trim().length < 1 ||
 title.trim().length > 60 || /[\u0000-\u001f\u007f]/.test(title);
const meta = r => ({id:r.id,accountId:r.account_id,title:r.title,
 createdAt:r.created_at,updatedAt:r.updated_at});
const item = (r,hid) => ({id:r.id,caption:r.caption || "",position:r.position,
 createdAt:r.created_at,expiresAt:r.expires_at,
 durationMs:r.duration_ms || null,
 media:{id:r.media_id,type:r.media_type,mimeType:r.mime_type,url:`/api/highlights/${hid}/items/${r.id}/media`,
   requiresAuth:true,transport:"bearer-fetch"}});

router.use((req,res,next)=>{
 res.set({"Cache-Control":"private, no-store, max-age=0","Vary":"Authorization",
   "X-Content-Type-Options":"nosniff"});
 if(process.env.BASUBASA_STORIES_ENABLED!=="1" || process.env.BASUBASA_HIGHLIGHTS_ENABLED!=="1")
   return res.status(404).json({success:false,error:"API endpoint not found"});
 next();
});
router.use(requireAuth);
router.use((req,res,next)=>req.user.accountType==="normal"?next():
 res.status(403).json({success:false,error:"Normal account required"}));

router.post("/",requireUnrestricted,async(req,res)=>{
 const title=req.body?.title;
 if(badTitle(title))return res.status(400).json({success:false,error:"Invalid title"});
 let rejection;
 const reject=(status,body)=>{rejection=Object.assign(new Error('Mutation rejected'),{status,body});throw rejection;};
 try {
  const request = createRequest.prepare(req,'highlight_create',[title.trim()]);
  const outcome=await createRequest.run(pool,[req.user.id],async client=>{
  if(lifecycle.isEnabled()) {
    const signed=await lifecycle.execute(client,req.user,'highlight_create',null,null,title.trim());
    if(signed.status!==201)return reject(signed.status,signed.body);
    return signed.body;
  }
  const owner=await client.query("SELECT id FROM public.accounts WHERE id=$1 AND status='active' FOR UPDATE",[req.user.id]);
  if(!owner.rowCount){return reject(403,{success:false,error:"Account unavailable"});}
  const count=await client.query("SELECT COUNT(*)::int AS n FROM public.story_highlights WHERE account_id=$1 AND deleted_at IS NULL",[req.user.id]);
  if(count.rows[0].n>=20){return reject(429,{success:false,error:"Maximum 20 Highlights"});}
  const insert=await client.query(`INSERT INTO public.story_highlights(account_id,title)
      VALUES($1,$2) RETURNING id,account_id,title,created_at,updated_at`,[req.user.id,title.trim()]);
  return {success:true,highlight:meta(insert.rows[0])};
   },{user:req.user,accountType:'normal'},request);
  return res.status(outcome.replayed ? 200 : 201).json(outcome);
 }catch(e){
  if(createRequest.respondError(res,e))return;
  if(e===rejection)return res.status(rejection.status).json(rejection.body);
  if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});logFailureSafely('api.route',"Highlight create:",e.code||e.name);return res.status(503).json({success:false,error:"Highlight temporarily unavailable"});}
});

router.get("/users/:accountId",async(req,res)=>{
 if(!UUID.test(req.params.accountId))return notFound(res);
 try{const rows=await listVisibleHighlights(req.params.accountId,req.user.id);
  return res.json({success:true,highlights:rows.map(meta)});
 }catch(e){logFailureSafely('api.route',"Highlight list:",e.code||e.name);return res.status(503).json({success:false,error:"Highlights temporarily unavailable"});}
});

router.get("/:highlightId",async(req,res)=>{
 if(!UUID.test(req.params.highlightId))return notFound(res);
 try{
  const h=await visibleHighlight(req.params.highlightId,req.user.id);
  if(!h)return notFound(res);
  const rows=await listVisibleHighlightStories(h.id,req.user.id);
  return res.json({success:true,highlight:{...meta(h),items:rows.map(r=>item(r,h.id))}});
 }catch(e){logFailureSafely('api.route',"Highlight detail:",e.code||e.name);return res.status(503).json({success:false,error:"Highlight temporarily unavailable"});}
});

router.patch("/:highlightId",requireUnrestricted,async(req,res)=>{
 const {highlightId}=req.params;
 if(!UUID.test(highlightId))return notFound(res);
 const title=req.body?.title;
 if(badTitle(title))return res.status(400).json({success:false,error:"Invalid title"});
 // Future signed cutover MUST not fall back to the unsigned SQL rename path.
 if(lifecycle.isEnabled())return lifecycle.respond(pool,req,res,'highlight_rename',highlightId,null,title.trim());
 try{
  const r=await accountWriterTransaction(pool,[req.user.id],client=>client.query(`UPDATE public.story_highlights
    SET title=$3,updated_at=clock_timestamp()
    WHERE id=$1 AND account_id=$2 AND deleted_at IS NULL
    RETURNING id,account_id,title,created_at,updated_at`,[highlightId,req.user.id,title.trim()]),{user:req.user,accountType:'normal'});
  return r.rowCount?res.json({success:true,highlight:meta(r.rows[0])}):notFound(res);
 }catch(e){logFailureSafely('api.route',"Highlight rename:",e.code||e.name);return res.status(503).json({success:false,error:"Highlight temporarily unavailable"});}
});

router.delete("/:highlightId",requireUnrestricted,async(req,res)=>{
 const {highlightId}=req.params;
 if(!UUID.test(highlightId))return notFound(res);
 if(lifecycle.isEnabled())return lifecycle.respond(pool,req,res,'highlight_delete',highlightId);
 let rejection;
 const reject=(status,body)=>{rejection=Object.assign(new Error('Mutation rejected'),{status,body});throw rejection;};
 try {
  const outcome=await accountWriterTransaction(pool,[req.user.id],async client=>{
  const h=await client.query(`SELECT id FROM public.story_highlights
    WHERE id=$1 AND account_id=$2 AND deleted_at IS NULL FOR UPDATE`,[highlightId,req.user.id]);
  if(!h.rowCount){return reject(404,{success:false,error:'Highlight not found'});}
  await client.query("DELETE FROM public.story_highlight_items WHERE highlight_id=$1",[highlightId]);
  await client.query(`UPDATE public.story_highlights SET deleted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,[highlightId]);
  return {success:true,deleted:true};
   },{user:req.user,accountType:'normal'});
  return res.status(200).json(outcome);
 }catch(e){
  if(e===rejection)return res.status(rejection.status).json(rejection.body);
  if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});logFailureSafely('api.route',"Highlight delete:",e.code||e.name);return res.status(503).json({success:false,error:"Highlight temporarily unavailable"});}
});

router.post("/:highlightId/items",requireUnrestricted,async(req,res)=>{
 const {highlightId}=req.params;
 const storyId=req.body?.storyId;
 if(!UUID.test(highlightId)||!UUID.test(storyId||""))return res.status(400).json({success:false,error:"Invalid Highlight or Story"});
 if(lifecycle.isEnabled())return lifecycle.respond(pool,req,res,'highlight_add',highlightId,storyId);
 let rejection;
 const reject=(status,body)=>{rejection=Object.assign(new Error('Mutation rejected'),{status,body});throw rejection;};
 try {
  const outcome=await accountWriterTransaction(pool,[req.user.id],async client=>{
  const h=await client.query(`SELECT id FROM public.story_highlights
    WHERE id=$1 AND account_id=$2 AND deleted_at IS NULL FOR UPDATE`,[highlightId,req.user.id]);
  if(!h.rowCount){return reject(404,{success:false,error:'Highlight not found'});}
  const held=await client.query(`SELECT s.id FROM public.stories s
    JOIN public.media_assets m ON m.id=s.media_id AND m.owner_account_id=s.account_id
    WHERE s.id=$1 AND s.account_id=$2 AND s.deleted_at IS NULL
      AND s.expires_at>clock_timestamp() FOR SHARE OF s,m`,[storyId,req.user.id]);
  if(held.rowCount!==1)return reject(404,{success:false,error:'Story unavailable'});
  const story=await visibleStory(storyId,req.user.id,client);
  if(!story || story.account_id!==req.user.id){return reject(404,{success:false,error:"Story unavailable"});}
  const free=await client.query(`SELECT slot FROM generate_series(0,99) AS slot
     WHERE NOT EXISTS (SELECT 1 FROM public.story_highlight_items
       WHERE highlight_id=$1 AND position=slot)
     ORDER BY slot ASC LIMIT 1`,[highlightId]);
  if(!free.rowCount){return reject(429,{success:false,error:"Maximum 100 Highlight items"});}
  const added=await client.query(`INSERT INTO public.story_highlight_items(highlight_id,story_id,position)
     SELECT $1::uuid,$2::uuid,$3::integer FROM public.stories WHERE id=$2 AND expires_at>clock_timestamp() AND deleted_at IS NULL
     ON CONFLICT (highlight_id,story_id) DO NOTHING
     RETURNING story_id,position`,[highlightId,storyId,free.rows[0].slot]);
  if(!added.rowCount){return reject(409,{success:false,error:"Story already in Highlight"});}
  await client.query(`UPDATE public.story_highlights SET updated_at=clock_timestamp() WHERE id=$1`,[highlightId]);
  return {success:true,storyId,position:added.rows[0].position};
   },{user:req.user,accountType:'normal'});
  return res.status(201).json(outcome);
 }catch(e){
  if(e===rejection)return res.status(rejection.status).json(rejection.body);
  if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
  if(e.code==="23514"||e.code==="23505")return res.status(409).json({success:false,error:"Story is no longer available for Highlight"});
  logFailureSafely('api.route',"Highlight add:",e.code||e.name);return res.status(503).json({success:false,error:"Highlight temporarily unavailable"});
 }
});

router.delete("/:highlightId/items/:storyId",requireUnrestricted,async(req,res)=>{
 const {highlightId,storyId}=req.params;
 if(!UUID.test(highlightId)||!UUID.test(storyId))return notFound(res);
 if(lifecycle.isEnabled())return lifecycle.respond(pool,req,res,'highlight_remove',highlightId,storyId);
 let rejection;
 const reject=(status,body)=>{rejection=Object.assign(new Error('Mutation rejected'),{status,body});throw rejection;};
 try {
  const outcome=await accountWriterTransaction(pool,[req.user.id],async client=>{
  const h=await client.query(`SELECT id FROM public.story_highlights
    WHERE id=$1 AND account_id=$2 AND deleted_at IS NULL FOR UPDATE`,[highlightId,req.user.id]);
  if(!h.rowCount){return reject(404,{success:false,error:'Highlight not found'});}
  const deleted=await client.query(`DELETE FROM public.story_highlight_items
     WHERE highlight_id=$1 AND story_id=$2 RETURNING story_id`,[highlightId,storyId]);
  if(!deleted.rowCount){return reject(404,{success:false,error:'Highlight not found'});}
  await client.query(`UPDATE public.story_highlights SET updated_at=clock_timestamp() WHERE id=$1`,[highlightId]);
  return {success:true,deleted:true};
   },{user:req.user,accountType:'normal'});
  return res.status(200).json(outcome);
 }catch(e){
  if(e===rejection)return res.status(rejection.status).json(rejection.body);
  if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});logFailureSafely('api.route',"Highlight remove:",e.code||e.name);return res.status(503).json({success:false,error:"Highlight temporarily unavailable"});}
});

async function streamHighlight(req,res){
 res.set({"Cache-Control":"private, no-store, max-age=0, must-revalidate","CDN-Cache-Control":"no-store","Surrogate-Control":"no-store","Pragma":"no-cache","Vary":"Authorization","Referrer-Policy":"no-referrer","Accept-Ranges":"bytes",
   "Access-Control-Expose-Headers":"Content-Range, Accept-Ranges, Content-Length"});
 const {highlightId,storyId}=req.params;
 if(!UUID.test(highlightId)||!UUID.test(storyId))return notFound(res);
 try{
  return await serveVerifiedStoryMedia({req,res,pool,r2,notFound,
   lookup:()=>visibleHighlightStory(highlightId,storyId,req.user.id)});
 }catch(e){if(e instanceof InvalidMediaRange)return res.sendStatus(416);
  if(res.headersSent){res.destroy(e);return;}
  logFailureSafely('api.route',"Highlight stream:",e.code||e.name);
  return res.status(503).json({success:false,error:"Highlight media temporarily unavailable"});}
}
router.get("/:highlightId/items/:storyId/media",streamHighlight);
router.head("/:highlightId/items/:storyId/media",streamHighlight);
module.exports=router;
