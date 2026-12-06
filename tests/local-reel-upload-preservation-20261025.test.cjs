'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../backend/routes/reels.js'),'utf8').replace(/\r\n/g,'\n');
const route=source.indexOf('"/upload",');
const start=source.indexOf('async (req, res) => {',route);
const end=source.indexOf('\n    }\n);',start);
assert(start>0&&end>start);
const actualHandler=source.slice(start,end+'\n    }'.length);
async function run(fault={}){
 const calls=[],removed=[],releases=[];let releasesProcessor=0;
 const original=Error('synthetic primary failure'),rollback=Error('synthetic rollback failure');
 const context={crypto,path:path.posix,VIDEO_DIR:'/private/videos',THUMBNAIL_DIR:'/private/thumbnails',
  MAX_DURATION_SECONDS:60,ABSOLUTE_OUTPUT_BYTES:50000000,TARGET_OUTPUT_BYTES:45000000,MIN_VIDEO_BITRATE_KBPS:100,
  process:{env:{}},console:{warn(){}},require(name){assert.equal(name,'../services/r2Rollout');return {shouldUseR2:()=>false};},
  fs:{stat:async()=>({size:1024})},probeVideo:async()=>({duration:5}),
  parseReelMusicSelection:()=>({selection:null}),calculateVideoBitrateKbps:()=>1000,
  transcodeReel:async()=>{},createThumbnail:async()=>{},
  pool:{connect:async()=>({query:async sql=>{
   calls.push(sql);
   if(sql==='BEGIN'&&fault.begin)throw original;
   if(sql==='COMMIT'&&fault.commit)throw original;
   if(sql==='ROLLBACK'&&fault.rollback)throw rollback;
   if(sql.includes('INSERT INTO media_assets')&&fault.write)throw original;
   return {rowCount:1,rows:[{id:'synthetic',is_private:false,caption:null}]};
  },release(e){releases.push(e);if(fault.release)throw original;}})},
  mirrorUploadedMedia:async()=>{if(fault.afterCommit)throw original;},
  reelMediaFields:()=>({}),logError(){},
  safeUnlink:async p=>{if(p)removed.push(p);},releaseReelProcessor(){releasesProcessor++;}
 };
 const handler=vm.runInNewContext('('+actualHandler+')',context);
 const res={statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this;},
  status(code){this.statusCode=code;return this;},json(value){this.body=value;return this;}};
 await handler({file:{path:'/private/scratch/raw.upload'},body:{},user:{id:crypto.randomUUID(),accountType:'normal'}},res);
 assert.equal(releases.length,1);assert.equal(releasesProcessor,1);
 assert(removed.includes('/private/scratch/raw.upload'));
 return {calls,removed,releases,res,original,rollback};
}
const finalFiles=x=>x.removed.filter(p=>/\/(videos|thumbnails)\//.test(p));
test('uncertain COMMIT retains video and thumbnail, discards client, never rolls back or retries',async()=>{
 const x=await run({commit:true});assert.equal(x.res.statusCode,409);
 assert.equal(x.res.body.code,'MEDIA_UPLOAD_RECONCILIATION_REQUIRED');assert.equal(x.res.headers['Cache-Control'],'no-store');
 assert.equal(x.calls.filter(q=>q==='COMMIT').length,1);assert(!x.calls.includes('ROLLBACK'));
 assert.equal(x.releases[0],x.original);assert.deepEqual(finalFiles(x),[]);
});
test('failed ROLLBACK retains possibly referenced pair and discards client once',async()=>{
 const x=await run({write:true,rollback:true});assert.equal(x.res.statusCode,409);
 assert.equal(x.calls.filter(q=>q==='ROLLBACK').length,1);assert(!x.calls.includes('COMMIT'));
 assert.equal(x.releases[0],x.rollback);assert.deepEqual(finalFiles(x),[]);
});
test('confirmed rollback cleans unpublished pair and releases healthy client',async()=>{
 const x=await run({write:true});assert.equal(x.res.statusCode,500);
 assert.equal(x.calls.filter(q=>q==='ROLLBACK').length,1);assert.equal(x.releases[0],undefined);assert.equal(finalFiles(x).length,2);
});
test('failed BEGIN discards client without ROLLBACK and cleans unpublished pair',async()=>{
 const x=await run({begin:true});assert(!x.calls.includes('ROLLBACK'));assert(!x.calls.includes('COMMIT'));
 assert.equal(x.releases[0],x.original);assert.equal(finalFiles(x).length,2);
});
test('successful local upload retains both authoritative files',async()=>{
 const x=await run();assert.equal(x.res.statusCode,201);assert.equal(x.calls.filter(q=>q==='COMMIT').length,1);
 assert(!x.calls.includes('ROLLBACK'));assert.equal(x.releases[0],undefined);assert.deepEqual(finalFiles(x),[]);
});
test('failure after successful COMMIT cannot roll back or delete authoritative media',async()=>{
 const x=await run({afterCommit:true});assert.equal(x.res.statusCode,409);assert(!x.calls.includes('ROLLBACK'));
 assert.equal(x.releases[0],undefined);assert.deepEqual(finalFiles(x),[]);
});
test('release failure after successful COMMIT retains media without a second release',async()=>{
 const x=await run({release:true});assert.equal(x.res.statusCode,409);assert(!x.calls.includes('ROLLBACK'));
 assert.deepEqual(finalFiles(x),[]);
});
