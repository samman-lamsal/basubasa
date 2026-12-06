'use strict';
// Stop at a child-safety allegation: later provider failures must not erase it.
async function scanVideoFrameFindings(frames,{readFrame,moderate}){
 const review=[],categories=[];let scanned=0;
 for(const framePath of frames){
  const frame=await readFrame(framePath);let result;
  try{
   if(!Buffer.isBuffer(frame)||frame.length>8000000)throw Error('InvalidVideoFrame');
   result=await moderate(frame,'image/jpeg');
  }finally{if(Buffer.isBuffer(frame))frame.fill(0);}
  scanned++;
  if(result?.categories?.['sexual/minors']===true){categories.push('sexual/minors');review.push(scanned);break;}
  if(!result||!['candidate_clear','review'].includes(result.decision))throw Error('InvalidVideoFrameResult');
  if(result.decision!=='candidate_clear')review.push(scanned);
 }
 return {frames_scanned:scanned,review_frame_numbers:review,triggered_categories:categories};
}
async function finishVideoEvidence(summary,cleanup,reportFailure){
 try{await cleanup();}catch(error){
  if(!summary)throw error;
  // Preserve detected evidence and make cleanup failure durable in the result.
  summary.temporary_cleanup_failed=true;
  try{if(typeof reportFailure==='function')await reportFailure();}catch{/* a rejected async logger must not erase a child finding */}
 }
}
module.exports={scanVideoFrameFindings,finishVideoEvidence};
