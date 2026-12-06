'use strict';
const crypto=require('node:crypto');
const operations=new Set(['lookup','login','refresh','logout','logout_all','revoke','list','normalize']);
function signedRequest(operation,args) {
    if(!operations.has(operation)||!Array.isArray(args))throw Error('Invalid session operation');
    const key=process.env.BASUBASA_AUTH_CAPABILITY_KEY_HEX;
    if(typeof key!=='string'||key.length!==64||!/^[a-f0-9]+$/i.test(key))throw Error('Session capability unavailable');
    const body=JSON.stringify(['basubasa-session-v1',operation,args,crypto.randomUUID(),Math.floor(Date.now()/1000)+30]);
    return {body,signature:crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body,'utf8').digest('hex')};
}
async function invoke(db,operation,args) {
    const proof=signedRequest(operation,args);
    const q=await db.query('SELECT public.basubasa_session_capability_v1($1::text,$2::text) AS result',[proof.body,proof.signature]);
    if(q.rowCount!==1||!q.rows[0]?.result||typeof q.rows[0].result.outcome!=='string')throw Error('Invalid session capability result');
    return q.rows[0].result;
}
module.exports={signedRequest,invoke};
