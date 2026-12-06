'use strict';
// Validate only the existing generic report endpoint's required object body.
// This does not authorize a report or change moderation/retention decisions.
module.exports=function reportBodyGuard(req,res,next){
  const route=req.path?.replace(/\/$/,'').toLowerCase();
  if(req.method!=='POST' || route!=='/api/reports')return next();
  if(!req.body || typeof req.body!=='object' || Array.isArray(req.body)){
    res.set('Cache-Control','no-store');
    return res.status(400).json({success:false,error:'Report body must be a JSON object'});
  }
  return next();
};
