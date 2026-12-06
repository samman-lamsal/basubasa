'use strict';
// REVIEW ONLY. The live source-latched routes cannot enter this branch.
// A future separately authorized composition root must supply a validated
// assembly explicitly via app.locals; never construct a login pool or read
// dedicated worker credentials from the public request or ordinary web pool.
const {isImageUploadCutoverAssembly}=require('../../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
function unavailable(){
 const e=new Error('Attested upload composition not accepted');
 e.code='R2_IMAGE_CUTOVER_NOT_ACCEPTED';
 return e;
}
function requireImageReviewCutover(req){
 const assembly=req?.app?.locals?.basubasaImageCutoverAssembly;
 if(!isImageUploadCutoverAssembly(assembly))throw unavailable();
 return assembly;
}
module.exports={requireImageReviewCutover};
