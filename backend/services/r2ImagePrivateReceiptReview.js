'use strict';
// REVIEW ONLY. Verify the exact, already-committed private media identity
// before an image/avatar HTTP handler emits 201. Does not authorize publication,
// retry, physical deletion, or enabling the attested upload source latch.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function refuse(){
    const e=new Error('Attested media receipt cannot be confirmed');
    e.code='R2_UPLOAD_RECONCILIATION_REQUIRED';
    return e;
}
function confirmPrivateReceipt({attached,mediaId,ownerAccountId,objectKey,purpose,bytes,width,height}) {
    const m=attached?.media;
    const mappedPurpose=purpose==='post_image'?'post':purpose==='avatar'?'avatar':null;
    if (!mappedPurpose || !UUID.test(mediaId||'') || !UUID.test(ownerAccountId||'') ||
        typeof objectKey!=='string' || objectKey!==(mappedPurpose==='avatar' ?
            `avatars/${mediaId}.webp` : `posts/images/${mediaId}.webp`) ||
        !Number.isSafeInteger(bytes) || bytes<1 || bytes>20_000_000 ||
        !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width<1 || height<1 ||
        attached?.deliveryApproved!==false ||
        attached?.physicalDeletionAuthorized!==false ||
        !m || m.id!==mediaId || m.owner_account_id!==ownerAccountId ||
        m.storage_provider!=='r2' || m.object_key!==objectKey ||
        m.media_type!=='image' || m.purpose!==mappedPurpose ||
        m.mime_type!=='image/webp' || m.status!=='ready' ||
        m.public_delivery_status!=='pending' ||
        m.public_delivery_approved_at!==null ||
        Number(m.size_bytes)!==bytes || m.width!==width || m.height!==height ||
        !m.created_at) throw refuse();
    return m;
}
module.exports={confirmPrivateReceipt};
