'use strict';
const {logError:logFailureSafely}=require('./safeErrorLog');

const pool = require('../db');
const { signedCreation, UUID } = require('./commentCreationProof');
// Mounted only after JWT, bound-session, account restriction and visibility gates.
// No caller-provided actor, alias, identity mode or signature is accepted.
module.exports = async function createComment(req,res) {
    const {postId,content,parentCommentId=null} = req.body || {};
    const requestId = req.get('Idempotency-Key');
    if (typeof postId !== 'string' || !UUID.test(postId) ||
        (parentCommentId !== null && (typeof parentCommentId !== 'string' || !UUID.test(parentCommentId))) ||
        typeof requestId !== 'string' || !UUID.test(requestId) ||
        typeof content !== 'string' || !content.trim() || content.trim().length>3000) {
        return res.status(400).json({success:false,error:'Valid post, content and UUID Idempotency-Key are required'});
    }
    try {
        const cleaned=content.trim();
        const proof=signedCreation(req.user,requestId,postId,parentCommentId,cleaned);
        // One function statement = one transaction including notification and nonce.
        const result=await pool.query(`SELECT public.basubasa_comment_create_v1(
            $1::uuid,$2::uuid,$3::integer,$4::uuid,$5::uuid,$6::uuid,$7::text,$8::bigint,$9::text
        ) AS result`,[req.user.id,req.user.sessionId,req.user.authVersion,requestId,
            postId,parentCommentId,cleaned,proof.expiresAt,proof.signature]);
        if(result.rowCount!==1)throw Error('Invalid create response');
        const value=result.rows[0]?.result;
        const failures={hidden:[404,'Post not found'],denied:[404,'Comment unavailable'],
            blocked:[403,'You cannot interact with this user'],parent:[400,'Invalid parent comment'],
            not_ready:[503,'Comment identity schema is not ready'],duplicate:[409,'Request already used']};
        if(value && Object.hasOwn(failures,value.outcome)) {
            const [status,error]=failures[value.outcome];return res.status(status).json({success:false,error});
        }
        if(value?.outcome!=='created' || !UUID.test(value.id || '') ||
            value.postId!==postId.toLowerCase() || value.parentCommentId!==(parentCommentId?.toLowerCase() || null) ||
            value.content!==cleaned || typeof value.createdAt!=='string' || !Number.isFinite(Date.parse(value.createdAt)) ||
            typeof value.alias!=='string' || value.alias.length!==13 || !/^anon_[0-9a-f]{8}$/.test(value.alias)) throw Error('Invalid create response');
        // Explicit allowlist, never serialize the raw database object.
        return res.status(201).json({success:true,comment:{id:value.id,postId:value.postId,
            parentCommentId:value.parentCommentId,content:value.content,createdAt:value.createdAt,
            author:{type:'anonymous',alias:value.alias}}});
    } catch(error) {
        logFailureSafely('api.service','Create comment error:',error);
        return res.status(500).json({success:false,error:'Could not create comment'});
    }
};
