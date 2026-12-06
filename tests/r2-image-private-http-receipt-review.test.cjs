'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {confirmPrivateReceipt}=require('../backend/services/r2ImagePrivateReceiptReview.js');
const ID='44c97b82-e38a-49f6-b390-7aee052f62aa';
const OWNER='db376fb9-e72c-4317-8bef-ef4031830156';
function fixture(purpose='post_image'){
    const avatar=purpose==='avatar';
    const objectKey=`${avatar?'avatars':'posts/images'}/${ID}.webp`;
    const width=avatar?512:640,height=avatar?512:480;
    const bytes=35;
    return {mediaId:ID,ownerAccountId:OWNER,objectKey,purpose,bytes,width,height,
        attached:{deliveryApproved:false,physicalDeletionAuthorized:false,media:{
            id:ID,owner_account_id:OWNER,object_key:objectKey,storage_provider:'r2',
            media_type:'image',purpose:avatar?'avatar':'post',mime_type:'image/webp',
            size_bytes:'35',width,height,status:'ready',public_delivery_status:'pending',
            public_delivery_approved_at:null,created_at:'2026-10-17T00:00:00Z'
        }}};
}
function denied(x){assert.throws(()=>confirmPrivateReceipt(x),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');}
function changeMedia(f,k,v){f.attached.media[k]=v;return f;}
test('exact private post receipt can be acknowledged',()=>{
    const f=fixture();assert.equal(confirmPrivateReceipt(f),f.attached.media);
});
test('exact private avatar receipt can be acknowledged',()=>{
    const f=fixture('avatar');assert.equal(confirmPrivateReceipt(f),f.attached.media);
});
test('unsupported receipt purpose never produces success',()=>denied({...fixture(),purpose:'reel'}));
test('wrong returned media id never produces success',()=>denied(changeMedia(fixture(),'id','9ef69f95-eabb-468e-8037-9df597f4ca02')));
test('wrong returned owner never produces success',()=>denied(changeMedia(fixture(),'owner_account_id','9ef69f95-eabb-468e-8037-9df597f4ca02')));
test('wrong returned object key never produces success',()=>denied(changeMedia(fixture(),'object_key','avatars/'+ID+'.webp')));
test('non-R2 or non-webp media cannot be acknowledged',()=>{
    denied(changeMedia(fixture(),'storage_provider','local'));
    denied(changeMedia(fixture(),'mime_type','image/png'));
});
test('incorrect size or dimensions cannot be acknowledged',()=>{
    denied(changeMedia(fixture(),'size_bytes','36'));
    denied(changeMedia(fixture(),'height',123));
});
test('incorrect purpose and status cannot be acknowledged',()=>{
    denied(changeMedia(fixture(),'purpose','avatar'));
    denied(changeMedia(fixture(),'status','deleted'));
});
test('already publicly approved media cannot be acknowledged as private pending upload',()=>{
    denied(changeMedia(fixture(),'public_delivery_status','approved'));
    denied(changeMedia(fixture(),'public_delivery_approved_at','2026-10-17'));
});
test('missing privacy metadata refuses even if all visible IDs match',()=>{
    const f=fixture();delete f.attached.media.public_delivery_status;denied(f);
});
test('delivery/deletion authorization flags must both be explicitly false',()=>{
    denied({...fixture(),attached:{...fixture().attached,deliveryApproved:true}});
    denied({...fixture(),attached:{...fixture().attached,physicalDeletionAuthorized:true}});
    denied({...fixture(),attached:{...fixture().attached,physicalDeletionAuthorized:undefined}});
});
test('receipt must include a record and a commit timestamp',()=>{
    denied({...fixture(),attached:{deliveryApproved:false,physicalDeletionAuthorized:false}});
    denied(changeMedia(fixture(),'created_at',null));
});
test('HTTP route and coordinator remain source-locked, without direct worker credentials',()=>{
    const root=path.join(__dirname,'..');
    const route=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8');
    const adapter=fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
    assert.equal((route.match(/media = await assembly.attachPrivate\(/g)||[]).length,2);
    assert.match(adapter,/const RELEASE_APPROVED_IN_SOURCE = false;/);
    assert.match(route,/requireImageReviewCutover\(req\)/);
    assert.doesNotMatch(route,/new\s+Pool\s*\(/);
    assert.doesNotMatch(route,/createDedicatedImageLoginBoundary/);
});
