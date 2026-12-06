'use strict';
// Review-only signed mutation boundary. No environment variable opens this gate.
const crypto=require('node:crypto');
const RELEASE_APPROVED_IN_SOURCE=false;
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(x);
const ops=new Set(['story_create','story_delete','highlight_create','highlight_add','highlight_remove','highlight_delete','highlight_rename']);
function sign(user,operation,target=null,secondary=null,text=null,key=process.env.BASUBASA_STORY_LIFECYCLE_KEY_HEX){
 if(!user||user.accountType!=='normal'||!uuid(user.id)||!uuid(user.sessionId)||!Number.isSafeInteger(user.authVersion)||user.authVersion<0||
  !ops.has(operation)||typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid Story mutation authority');
 if((target!==null&&!uuid(target))||(secondary!==null&&!uuid(secondary))||(text!==null&&(typeof text!=='string'||text.length>500)))throw Error('Invalid Story mutation scope');
 // Rename remains on the same signed, session-bound authority boundary.
 if(operation==='highlight_rename' && (!uuid(target)||secondary!==null||typeof text!=='string'||
     text.trim().length<1||text.trim().length>60||/[\u0000-\u001f\u007f]/.test(text)))throw Error('Invalid Highlight rename scope');
 const payload=JSON.stringify(['basubasa-story-lifecycle-v1',operation,target,secondary,text]);
 const body=JSON.stringify(['basubasa-attachment-v1','story',user.id,user.sessionId,user.authVersion,crypto.randomUUID(),
  crypto.createHash('sha256').update(payload).digest('hex'),Math.floor(Date.now()/1000)+25]);
 return {payload,body,mac:crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body).digest('hex')};
}
async function execute(pool,user,operation,target=null,secondary=null,text=null){
 const p=sign(user,operation,target,secondary,text);
 const q=await pool.query('SELECT public.basubasa_story_lifecycle_v1($1::text,$2::text,$3::text) AS result',[p.body,p.mac,p.payload]);
 const r=q.rows?.[0]?.result;
 if(q.rowCount!==1||!r||![200,201,404,409,422,429].includes(r.status)||!r.body||typeof r.body.success!=='boolean')throw Error('Invalid Story mutation result');
 return r;
}
async function respond(pool,req,res,...args){
 try{const r=await execute(pool,req.user,...args);return res.status(r.status).json(r.body);}
 catch{return res.status(503).json({success:false,error:'Mutation outcome unavailable; refresh before retrying',reconciliationRequired:true});}
}
module.exports={isEnabled:()=>RELEASE_APPROVED_IN_SOURCE,sign,execute,respond};
