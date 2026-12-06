'use strict';
// Allowlisted metadata only. Never serialize an Error, request, SQL parameters,
// headers, URL, body, stack, cause or third-party response.
const EVENTS=new Set(['api.unhandled','api.health','api.auth','api.posts','api.search','api.reels',
  'api.route','api.middleware','api.service']);
const CODES=new Set(['23503','23505','23514','40001','40P01','42501','57014','53300',
  'ECONNRESET','ECONNREFUSED','ETIMEDOUT','JsonWebTokenError','TokenExpiredError',
  'NotBeforeError']);
function ownValue(object,key){
  if(!object || (typeof object!=='object' && typeof object!=='function'))return undefined;
  try {return Object.getOwnPropertyDescriptor(object,key)?.value;}catch(_){return undefined;}
}
function record(event,values){
  let category='unclassified';
  for(const value of values){
    for(const field of ['code','name']){
      const code=ownValue(value,field);
      if(typeof code==='string' && CODES.has(code)){category=code;break;}
    }
    if(category!=='unclassified')break;
  }
  return {level:'error',event:EVENTS.has(event)?event:'api.unhandled',category};
}
function logError(event,...values){
  // Logging must not replace the original application's error/recovery path.
  try {console.error(JSON.stringify(record(event,values)));}catch(_){/* sink unavailable */}
}
module.exports={logError,record,ownValue};
