'use strict';
const crypto=require('node:crypto');
const {canonicalRequest, messageV2, createdCommentResponseV2}=require('./commentCreateV2Contract');
const {UUID}=require('./commentCreationProof');
const readiness=require('./identitySchemaReadiness');

// Deliberately not mounted until BOTH reviewed source-level gates are enabled.
// A lab-only PostgreSQL routine exists, but public.basubasa_comment_create_v2
// has NOT been installed or accepted in any deployable database.
function createHandler({query, gates, signingKey, clock}) {
  if(typeof query!=='function'||typeof signingKey!=='function'||typeof clock!=='function')
    throw Error('Invalid V2 adapter dependencies');
  return async function createCommentV2(req,res) {
    if(!gates || gates.IDENTITY_SCHEMA_READY!==true || gates.IDENTITY_WRITERS_READY!==true)
      return res.status(503).json({success:false,error:'Comment identity is not ready'});
    const body=req.body || {};
    const {postId,content,parentCommentId=null,authorMode}=body;
    const requestId=req.get('Idempotency-Key');
    if(typeof authorMode!=='string' || !['normal','anonymous'].includes(authorMode) ||
        typeof postId!=='string' || !UUID.test(postId) ||
        (parentCommentId!==null && (typeof parentCommentId!=='string' || !UUID.test(parentCommentId))) ||
        typeof requestId!=='string' || !UUID.test(requestId) ||
        typeof content!=='string' || !content.trim() || content.trim().length>3000)
      return res.status(400).json({success:false,error:'Invalid Comment request or Idempotency-Key'});
    // Match the existing reviewed V2 contract: normal accounts may explicitly
    // comment anonymously; anonymous accounts may never publish as normal.
    // Alias ownership and audience/context eligibility must still be enforced
    // by the unapproved database routine before either cutover gate opens.
    const accountType=req.user?.accountType;
    if(!['normal','anonymous'].includes(accountType) ||
       (accountType==='anonymous' && authorMode!=='anonymous'))
      return res.status(400).json({success:false,error:'Invalid Comment identity request'});
    let fields, signature;
    try {
      fields=canonicalRequest({actorId:req.user?.id,sessionId:req.user?.sessionId,
        authVersion:req.user?.authVersion,accountType:req.user?.accountType,
        requestId,postId,parentCommentId,content:content.trim(),authorMode,
        expiresAt:clock()+30});
    } catch {
      return res.status(400).json({success:false,error:'Invalid Comment identity request'});
    }
    try {
      const key=signingKey();
      if(typeof key!=='string'||!/^[0-9a-f]{64}$/i.test(key))
        return res.status(503).json({success:false,error:'Comment unavailable'});
      signature=crypto.createHmac('sha256',Buffer.from(key,'hex'))
        .update(messageV2(fields),'utf8').digest('hex');
      // Statement signature verified by reviewed SECURITY DEFINER SQL in a
      // future gated deployment; never grant runtime direct table INSERT.
      const r=await query(`SELECT public.basubasa_comment_create_v2(
        $1::uuid,$2::uuid,$3::integer,$4::uuid,$5::uuid,$6::uuid,$7::text,$8::text,$9::bigint,$10::text
      ) AS result`,[fields.actorId,fields.sessionId,fields.authVersion,
        fields.requestId,fields.postId,fields.parentCommentId,fields.content,
        fields.authorMode,fields.expiresAt,signature]);
      if(r?.rowCount!==1)throw Error('Malformed routine result');
      const value=r.rows?.[0]?.result;
      const failures={hidden:[404,'Post not found'],denied:[404,'Comment unavailable'],
        blocked:[403,'You cannot interact with this user'],parent:[400,'Invalid parent comment'],
        not_ready:[503,'Comment identity is not ready'],duplicate:[409,'Request already used']};
      if(value && Object.hasOwn(failures,value.outcome)){
        const [status,error]=failures[value.outcome];
        return res.status(status).json({success:false,error});
      }
      // Response validator rejects inconsistent mode, actor, context and alias
      // ownership, then serializes public author fields only.
      const comment=createdCommentResponseV2(value,fields);
      return res.status(201).json({success:true,comment});
    } catch {
      return res.status(500).json({success:false,error:'Could not create comment'});
    }
  };
}
// Production route selector never imports this module when its gates are closed.
const handler=createHandler({
  query:(sql,params)=>require('../db').query(sql,params),
  gates:readiness,
  signingKey:()=>process.env.BASUBASA_COMMENT_MUTATION_SIGNING_KEY_HEX,
  clock:()=>Math.floor(Date.now()/1000)
});
module.exports=handler;
module.exports.createHandlerForTest=createHandler;
