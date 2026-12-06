'use strict';
const {ownValue}=require('./safeErrorLog');
const POST_OPTIONS=new Set(['Invalid post request','Invalid posting mode','Invalid account type',
    'Normal profile required','Invalid post lifetime']);
function postOptionsMessage(error){
    const message=ownValue(error,'message');
    return POST_OPTIONS.has(message)?message:'Invalid post request';
}
function postMediaMessage(error){
    return ownValue(error,'code')==='POST_MEDIA_IDENTITY_CONFLICT'
        ? 'Use a fresh upload for this post identity' : 'Media unavailable';
}
function imageUploadMessage(error){
    return ownValue(error,'message')==='Only JPEG, PNG and WebP images are allowed'
        ? 'Only JPEG, PNG and WebP images are allowed' : 'Invalid upload';
}
function gifFailure(error,search=false){
    const status=ownValue(error,'statusCode')===503?503:502;
    return {status,message:status===503?'GIF service temporarily unavailable':
        search?'Could not search GIFs':'Could not load GIFs'};
}
module.exports={postOptionsMessage,postMediaMessage,imageUploadMessage,gifFailure};
