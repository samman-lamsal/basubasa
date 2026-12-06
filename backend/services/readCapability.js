'use strict';
// Integrated internal adapter. verifiedClaims MUST originate from successful HS256
// JWT verification, never a body/header-supplied actor object.
const crypto=require('node:crypto');
const readiness=require('./identitySchemaReadiness');
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x)&&x.length===36;
function signRead({verifiedClaims,operation,postId=null,purpose=null,cursorTime=null,cursorId=null,limit=null},key,now=Date.now()){
 if(typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key))throw Error('Read key unavailable');
 if(!['account','visibility','comments'].includes(operation))throw Error('Read operation invalid');
 let actor=null,session=null,version=null;
 if(verifiedClaims!==null){const c=verifiedClaims;if(!c||!uuid(c.sub)||!uuid(c.sessionId)||!Number.isSafeInteger(c.authVersion)||c.authVersion<0)throw Error('Bound verified claims required');actor=c.sub.toLowerCase();session=c.sessionId.toLowerCase();version=c.authVersion;}
 if(operation==='account'&&(!actor||postId!==null||purpose!==null))throw Error('Account read requires own session');
 if(operation==='visibility'&&(!uuid(postId)||!['private','read','interact'].includes(purpose)||(!actor&&purpose==='interact')))throw Error('Visibility scope invalid');
 if(operation!=='comments'&&(cursorTime!==null||cursorId!==null||limit!==null))throw Error('Unexpected page scope');
 if(operation==='comments'&&(!uuid(postId)||purpose!=='read'||!Number.isInteger(limit)||limit<1||limit>51||(cursorTime===null)!==(cursorId===null)||(cursorId!==null&&(!uuid(cursorId)||typeof cursorTime!=='string'||!Number.isFinite(Date.parse(cursorTime))))))throw Error('Invalid page scope');
 const body=JSON.stringify(['basubasa-read-v2',operation,actor,session,version,postId?.toLowerCase()??null,purpose,cursorTime,cursorId?.toLowerCase()??null,limit,Math.floor(now/1000)+30]);
 return {body,signature:crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body,'utf8').digest('hex')};
}
async function readCapability(db,input,key){const p=signRead(input,key);
  const ready=readiness.IDENTITY_SCHEMA_READY===true&&readiness.IDENTITY_WRITERS_READY===true;
  const sql=input.operation==='visibility'&&ready
   ? 'SELECT public.basubasa_visibility_capability_v3($1::text,$2::text) AS result'
   : input.operation==='comments'&&ready
     ? 'SELECT public.basubasa_comments_capability_v2($1::text,$2::text) AS result'
     : 'SELECT public.basubasa_read_capability_v2($1::text,$2::text) AS result';
 const q=await db.query(sql,[p.body,p.signature]);if(q.rowCount!==1||!['ok','invalid'].includes(q.rows[0]?.result?.outcome))throw Error('Invalid read capability result');return q.rows[0].result;}
function claims(user){return user===null?null:{sub:user?.id,sessionId:user?.sessionId,authVersion:user?.authVersion};}
async function signedRead(db,{user, ...scope}){return readCapability(db,{...scope,verifiedClaims:claims(user)},process.env.BASUBASA_READ_CAPABILITY_KEY_HEX);}
module.exports={signRead,readCapability,signedRead};
