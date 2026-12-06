'use strict';
const crypto = require('node:crypto');
const transaction = require('./accountWriterTransaction');
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const operations = Object.freeze({post_create:'post',story_create:'story',highlight_create:'highlight',reel_comment_create:'comment'});
function error(code,status,message) { return Object.assign(new Error(message),{code,status,createRequestError:true}); }

// Keys carry their original time so purging a receipt never makes an old key
// usable again. The database independently checks time and immutable binding.
function prepare(req, operation, fields) {
    const key = req.get('Idempotency-Key');
    if (typeof key !== 'string' || key.length !== 36 || !UUID7.test(key)) {
        throw error('CREATE_KEY_INVALID',400,'A lowercase UUIDv7 Idempotency-Key is required');
    }
    if (!Object.hasOwn(operations,operation) || !Array.isArray(fields)) throw new TypeError('Unknown create operation');
    const issued = parseInt(key.replaceAll('-','').slice(0,12),16);
    const window = operation === 'story_create' ? 86400000 : 604800000;
    if (issued > Date.now()+30000 || issued+window <= Date.now()) {
        throw error('CREATE_KEY_EXPIRED',410,'Request key is outside its retry window');
    }
    // Callers pass a fixed, normalized array of validated semantic fields.
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify([operation,...fields])).digest('hex');
    return Object.freeze({key,operation,payloadHash});
}

async function run(pool, accountIds, work, authorization, request) {
    if (!request || typeof request.key !== 'string' || request.key.length !== 36 || !UUID7.test(request.key) || !Object.hasOwn(operations,request.operation) ||
        !/^[a-f0-9]{64}$/.test(request.payloadHash || '') || !authorization?.user) throw new TypeError('Bound create request required');
    const actor = authorization.user.id.toLowerCase();
    // Use the existing transaction owner: authorization precedes receipt access,
    // authorization is revalidated before commit, and uncertain COMMIT is never
    // automatically replayed. One transaction includes all notifications/work.
    return transaction(pool,accountIds,async client=>{
        const params=[actor,request.key,request.operation,request.payloadHash];
        const claim=await client.query(`INSERT INTO public.basubasa_create_requests
            (account_id,request_key,operation,payload_hash) VALUES ($1,$2,$3,$4)
            ON CONFLICT (account_id,request_key) DO NOTHING RETURNING request_key`,params);
        if(claim.rowCount!==1){
            if(claim.rowCount!==0)throw Error('CREATE_RECEIPT_INVALID');
            const prior=await client.query(`SELECT operation,payload_hash,result_id,
                retry_until>clock_timestamp() AS valid FROM public.basubasa_create_requests
                WHERE account_id=$1 AND request_key=$2 FOR UPDATE`,params.slice(0,2));
            const row=prior.rows[0];
            if(prior.rowCount!==1 || !row || row.valid!==true)throw error('CREATE_KEY_EXPIRED',410,'Request receipt is no longer available');
            if(row.operation!==request.operation || row.payload_hash!==request.payloadHash)
                throw error('CREATE_KEY_CONFLICT',409,'Idempotency-Key was used with another payload');
            if(!UUID.test(row.result_id || ''))throw Error('CREATE_RECEIPT_INCOMPLETE');
            // Never replay cached content, aliases, media URLs or authorization.
            return {success:true,replayed:true,receipt:{status:'committed',resourceId:row.result_id}};
        }
        const payload=await work(client);
        const id=payload?.[operations[request.operation]]?.id;
        if(payload?.success!==true || !UUID.test(id || ''))throw Error('CREATE_RESULT_MISSING');
        const completed=await client.query(`UPDATE public.basubasa_create_requests SET result_id=$3
            WHERE account_id=$1 AND request_key=$2 AND result_id IS NULL
              AND retry_until>clock_timestamp() RETURNING result_id`,[actor,request.key,id]);
        if(completed.rowCount!==1)throw error('CREATE_KEY_EXPIRED',410,'Request expired before completion');
        return payload;
    },authorization);
}

function respondError(res,e){
    if(e?.createRequestError===true){res.status(e.status).json({success:false,code:e.code,error:e.message});return true;}
    // Trigger errors use stable messages without including key/payload/identity.
    if(e?.code==='23514' && e.message==='CREATE_KEY_EXPIRED'){
        res.status(410).json({success:false,code:'CREATE_KEY_EXPIRED',error:'Request key is outside its retry window'});return true;
    }
    return false;
}
module.exports={prepare,run,respondError};
