'use strict';
// Unpublished local scratch only. No arbitrary path, cloud object, media ID or
// shared upload directory can be submitted to this collector. Source-closed.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const RELEASE_APPROVED_IN_SOURCE=false;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FILES=['raw.upload','normalized.mp4','lease.json'];
async function createRegistry(root,{leaseMs=600000,now=()=>Date.now()}={}){
 if(!RELEASE_APPROVED_IN_SOURCE)throw Error('TEMP_COLLECTOR_NOT_RELEASED');
 if(process.platform!=='linux'||!path.isAbsolute(root)||path.normalize(root)!==root||!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>86400000)throw Error('OWNED_LINUX_ROOT_REQUIRED');
 const uid=process.getuid();
 async function directory(p){await fs.mkdir(p,{recursive:true,mode:0o700});const s=await fs.lstat(p);
  if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==uid||(s.mode&0o077)!==0||await fs.realpath(p)!==p)throw Error('UNSAFE_TEMP_DIRECTORY');}
 await directory(root);for(const name of ['active','quarantine','receipts','locks'])await directory(path.join(root,name));
 async function syncDir(p){const f=await fs.open(p,'r');try{await f.sync();}finally{await f.close();}}
 async function write(p,value){const tmp=p+'.'+crypto.randomUUID()+'.tmp';const f=await fs.open(tmp,'wx',0o600);
  try{await f.writeFile(JSON.stringify(value));await f.sync();}finally{await f.close();}
  await fs.rename(tmp,p);await syncDir(path.dirname(p));}
 async function readLease(dir,id){const p=path.join(dir,'lease.json');const h=await fs.open(p,require('node:fs').constants.O_RDONLY|require('node:fs').constants.O_NOFOLLOW);
  let x;try{const s=await h.stat();if(!s.isFile()||s.uid!==uid||s.nlink!==1||s.size>2048)throw Error('UNSAFE_TEMP_LEASE');x=JSON.parse(await h.readFile('utf8'));}finally{await h.close();}
  if(x.id!==id||!Number.isInteger(x.pid)||x.pid<1||!Number.isSafeInteger(x.expiresAt)||!Number.isSafeInteger(x.createdAt)||x.expiresAt-x.createdAt<1000||x.expiresAt-x.createdAt>86400000||!['active','released'].includes(x.state))throw Error('UNPROVEN_TEMP_OWNER');return x;}
 async function begin(){const id=crypto.randomUUID(),dir=path.join(root,'active',id);await directory(dir);
  const createdAt=now();await write(path.join(dir,'lease.json'),{id,pid:process.pid,createdAt,expiresAt:createdAt+leaseMs,state:'active'});
  return Object.freeze({id,raw:path.join(dir,'raw.upload'),output:path.join(dir,'normalized.mp4')});}
 async function release(id){if(!UUID.test(id))throw Error('INVALID_TEMP_ID');const dir=path.join(root,'active',id),x=await readLease(dir,id);
  if(x.pid!==process.pid)throw Error('FOREIGN_TEMP_OWNER');await write(path.join(dir,'lease.json'),{...x,state:'released'});}
 async function collectOne(id){
  if(!UUID.test(id))throw Error('INVALID_TEMP_ID');
  const execFile=require('node:util').promisify(require('node:child_process').execFile);
  try{const {stdout}=await execFile('/usr/bin/python3',['-I','-B',path.join(__dirname,'ownedTemporaryCollector_REVIEW_ONLY.py'),root,id,String(now())],{timeout:10000,maxBuffer:4096,env:{PATH:'/usr/bin:/bin'}});
   const result=JSON.parse(stdout);if(typeof result.outcome!=='string')throw Error('INVALID_RESULT');return result.outcome;
  }catch{return 'quarantined_unverified';}
 }
 async function sweep(limit=25){if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('BOUNDED_TEMP_SWEEP_REQUIRED');
  const pending=[];for(const entry of await fs.readdir(path.join(root,'receipts'))){if(!/^[a-f0-9-]{36}\.json$/.test(entry))continue;
   const r=JSON.parse(await fs.readFile(path.join(root,'receipts',entry),'utf8'));if(r.state==='deleting')pending.push(entry.slice(0,-5));}
  const ids=[...new Set([...(await fs.readdir(path.join(root,'quarantine'))),...(await fs.readdir(path.join(root,'active'))),...pending])].filter(n=>UUID.test(n)).sort().slice(0,limit);
  const results=[];for(const id of ids)results.push({id,outcome:await collectOne(id)});return results;}
 return Object.freeze({begin,release,collectOne,sweep});
}
module.exports={isEnabled:()=>RELEASE_APPROVED_IN_SOURCE,createRegistry};
