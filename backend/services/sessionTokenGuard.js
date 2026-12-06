'use strict';
const {signedRead}=require('./readCapability');
const {isUuid}=require('./accessTokenPolicy');
module.exports=async function(db,id,sessionId,authVersion){
 if(!isUuid(id)||!isUuid(sessionId)||!Number.isSafeInteger(authVersion)||authVersion<0)return false;
 return (await signedRead(db,{user:{id,sessionId,authVersion},operation:'account'})).outcome==='ok';
};
