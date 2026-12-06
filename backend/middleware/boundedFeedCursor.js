'use strict';
const {isUuid}=require('../services/accessTokenPolicy');
// Only established timestamp/UUID feed cursors. Other cursor contracts must
// be audited before adding an endpoint; do not apply globally to every API.
const PATHS=new Set(['/api/posts','/api/posts/following','/api/reels','/api/notifications']);
module.exports=function boundedFeedCursor(req,res,next){
  const route=req.path?.replace(/\/$/,'').toLowerCase();
  const comments=route?.match(/^\/api\/reels\/([^/]+)\/comments$/);
  const covered=PATHS.has(route)||(comments!==null&&comments!==undefined&&isUuid(comments[1]));
  if(!['GET','HEAD'].includes(req.method) || !covered)return next();
  const cursor=req.query?.cursor;
  if(cursor===undefined || cursor==='')return next();
  try{
    if(typeof cursor!=='string' || cursor.length>512 || !/^[A-Za-z0-9_+\/-]+={0,2}$/.test(cursor))throw Error();
    const value=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
    if(!value || Array.isArray(value) || typeof value.t!=='string' ||
       !Number.isFinite(Date.parse(value.t)) || !isUuid(value.id))throw Error();
    // Match our emitted UTC timestamp contract, preserving PostgreSQL's six
    // fractional digits. Date.parse alone accepts rollover dates and strings
    // (e.g. "1") that PostgreSQL does not interpret as the same timestamp.
    if(!/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value.t) ||
       new Date(value.t).toISOString().slice(0,19)!==value.t.slice(0,19))throw Error();
  }catch(_){
    res.set('Cache-Control','no-store');
    return res.status(400).json({success:false,error:'Invalid pagination cursor'});
  }
  return next();
};
