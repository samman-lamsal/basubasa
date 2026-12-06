'use strict';
const {logError,ownValue}=require('../services/safeErrorLog');
const MESSAGES=Object.freeze({400:'Invalid request',401:'Authentication required',
  403:'Access denied',404:'API endpoint not found',405:'Method not allowed',
  408:'Request timed out',409:'Request conflict',413:'Request body too large',
  415:'Unsupported media type',422:'Invalid request',429:'Too many requests. Please try again later.',
  500:'Internal server error',502:'Service temporarily unavailable',
  503:'Service temporarily unavailable',504:'Service temporarily unavailable'});
// http-errors (used by Express/body-parser) stores status on its error
// prototype. Read data descriptors only, with bounded traversal and no accessors.
function httpStatus(error){
  try{
    let current=error;
    for(let depth=0;current && current!==Object.prototype && depth<8;depth++){
      const descriptor=Object.getOwnPropertyDescriptor(current,'status');
      if(descriptor){
        const value=descriptor.value;
        return Number.isInteger(value) && value>=400 && value<=599 ? value : 500;
      }
      current=Object.getPrototypeOf(current);
    }
  }catch(_){/* malformed/proxy errors fail to a generic server response */}
  return 500;
}
module.exports=function safeErrorHandler(error,req,res,next){
  logError('api.unhandled',error);
  // Express must handle a partially transmitted response; never send JSON twice.
  if(res.headersSent)return next(new Error('Response could not be completed'));
  const status=httpStatus(error);
  let message=MESSAGES[status] || (status>=500?'Internal server error':'Request rejected');
  if(status===403 && ownValue(error,'code')==='CORS_ORIGIN_DENIED')message='Origin not allowed';
  res.set('Cache-Control','no-store');
  return res.status(status).json({success:false,error:message});
};
