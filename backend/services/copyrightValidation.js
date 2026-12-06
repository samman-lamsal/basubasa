'use strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TARGETS = new Set(['post', 'reel']);
const NOTICE_KEYS = new Set(['targetType','targetId','legalName','workDescription','rightsExplanation','evidenceUrl','signature','goodFaith','accuracy']);
const APPEAL_KEYS = new Set(['statement','signature','goodFaith']);

function ownPlainObject(body, keys) {
  return body !== null && typeof body === 'object' && !Array.isArray(body) &&
    Object.getPrototypeOf(body) === Object.prototype &&
    Object.keys(body).every(key => keys.has(key));
}
function trimmed(value,min,max) {
  if(typeof value !== 'string') return null;
  const s=value.trim();
  return s.length>=min && s.length<=max && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(s) ? s : null;
}
function publicUrl(value){
  if(value === null || value === undefined || value === '') return null;
  if(typeof value !== 'string' || value.length>512) return false;
  try {
    const u=new URL(value);
    if(u.protocol!=='https:' || u.username || u.password || !u.hostname || u.hostname.length>253 ||
      /^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::1\]?)$/i.test(u.hostname)) return false;
    return u.toString().length <= 512 ? u.toString() : false;
  } catch{return false;}
}
function validateNotice(body) {
 if(!ownPlainObject(body,NOTICE_KEYS)) return null;
 const legalName=trimmed(body.legalName,3,160);
 const workDescription=trimmed(body.workDescription,20,2000);
 const rightsExplanation=trimmed(body.rightsExplanation,30,3000);
 const signature=trimmed(body.signature,3,160);
 const evidenceUrl=publicUrl(body.evidenceUrl);
 if(!TARGETS.has(body.targetType) || !UUID.test(body.targetId||'') || !legalName || !workDescription ||
   !rightsExplanation || !signature || evidenceUrl===false || body.goodFaith!==true || body.accuracy!==true) return null;
 return {targetType:body.targetType,targetId:body.targetId.toLowerCase(),legalName,workDescription,rightsExplanation,evidenceUrl,signature};
}
function validateAppeal(body) {
 if(!ownPlainObject(body,APPEAL_KEYS)) return null;
 const statement=trimmed(body.statement,30,3000);
 const signature=trimmed(body.signature,3,160);
 if(!statement || !signature || body.goodFaith!==true) return null;
 return {statement,signature};
}
function validateNote(body){
 if(!ownPlainObject(body,new Set(['note']))) return null;
 return trimmed(body.note,10,2000);
}
module.exports={UUID,validateNotice,validateAppeal,validateNote,trimmed,publicUrl};
