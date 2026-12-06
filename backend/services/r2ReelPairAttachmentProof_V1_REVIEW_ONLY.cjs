'use strict';
// REVIEW ONLY. Do not mount or enable Reel routes. The principal must come
// from independently verified auth/session middleware, NEVER multipart data.
const crypto = require('node:crypto');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const VERSION = 'basubasa-reel-pair-attachment-v1';
function deny() { const e=new Error('Reel attachment proof denied');e.code='REEL_ATTACHMENT_PROOF_DENIED';throw e; }
function uid(s) { if(typeof s!=='string'||!UUID.test(s.toLowerCase()))deny();return s.toLowerCase(); }
function int(n,lo,hi) { if(!Number.isSafeInteger(n)||n<lo||n>hi)deny();return n; }
function sha(s) { if(typeof s!=='string'||!SHA.test(s))deny();return s; }
function canonicalPayload(a) {
 if(!a || typeof a!=='object'||Array.isArray(a))deny();
 const actor=uid(a.accountId), reel=uid(a.reelId);
 const video=uid(a.videoMediaId),thumb=uid(a.thumbnailMediaId);
 const vidAttempt=uid(a.videoAttemptId),thumbAttempt=uid(a.thumbnailAttemptId);
 if(new Set([actor,reel,video,thumb,vidAttempt,thumbAttempt]).size!==6)deny();
 const vb=int(a.videoBytes,100,49999999),tb=int(a.thumbnailBytes,100,20000000);
 const vsha=sha(a.videoSha),tsha=sha(a.thumbnailSha);
 const width=int(a.width,720,720),height=int(a.height,1280,1280);
 const tw=int(a.thumbnailWidth,360,360),th=int(a.thumbnailHeight,640,640);
 const duration=int(a.durationMs,1,60000);
 if(!['normal','anonymous'].includes(a.identity))deny();
 const track=a.trackId == null ? null : uid(a.trackId);
 const start=int(a.clipStartMs,0,3600000),clip=int(a.clipDurationMs,0,60000);
 if(track ? (clip<1000||clip>duration) : (start!==0||clip!==0))deny();
 const caption=a.caption;
 if(typeof caption!=='string' || caption.length>2200 || /\u0000/.test(caption))deny();
 const caphash=crypto.createHash('sha256').update(caption,'utf8').digest('hex');
 return [VERSION,actor,reel,video,thumb,vidAttempt,thumbAttempt,
   String(vb),vsha,String(tb),tsha,String(width),String(height),String(tw),String(th),
   String(duration),a.identity,track||'',String(start),String(clip),caphash].join('|');
}
function payloadHash(a) {return crypto.createHash('sha256').update(canonicalPayload(a),'utf8').digest('hex');}
function createReelProof({principal,attachment,secret,nowSec=Math.floor(Date.now()/1000)}) {
 if(!principal || typeof secret!=='string'||!SHA.test(secret))deny();
 const actor=uid(principal.id),session=uid(principal.sessionId);
 const version=int(principal.authVersion,0,2147483647);
 if(!['normal','anonymous'].includes(principal.accountType)||principal.accountType!==attachment?.identity ||
    actor!==uid(attachment?.accountId))deny();
 const request=uid(attachment.videoAttemptId);
 const now=int(nowSec,1,999999999999);
 const body=JSON.stringify(['basubasa-attachment-v1','reel',actor,session,version,request,payloadHash(attachment),now+30]);
 const signature=crypto.createHmac('sha256',Buffer.from(secret,'hex')).update(body,'utf8').digest('hex');
 return Object.freeze({body,signature});
}
module.exports={VERSION,canonicalPayload,payloadHash,createReelProof};
