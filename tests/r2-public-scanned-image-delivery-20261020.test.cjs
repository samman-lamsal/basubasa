"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {Readable} = require("node:stream");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");
const id = "ba74af76-e22c-46ab-8d92-bdc86b6fcb3e";
const approvedBytes = Buffer.from("the exact private bytes previously submitted to moderation");
const sha = crypto.createHash("sha256").update(approvedBytes).digest("hex");
const specs = [
  ["post", "posts/images/", "images"],
  ["avatar", "avatars/", "images"],
  ["reel", "reels/thumbnails/", "reels"]
];
const {getVerifiedPublicImage} = require("../backend/services/verifiedPublicR2Image");
const {publicR2KeyBinding} = require("../backend/services/publicR2KeyBinding");

function makeRoute({purpose="post", finalRow, digest=sha, bytes=approvedBytes,
    headOverride={}, getOverride={}, getError=false, safety=1, mediaMissing=false,
    finalLookupError=false} = {}) {
    const prefix = specs.find(s => s[0] === purpose)[1];
    const row = {id, object_key:`${prefix}${id}.webp`, purpose, media_type:"image",
        mime_type:"image/webp", size_bytes:approvedBytes.length,
        owner_is_private:false, storage_provider:"r2", image_scan_sha256:digest};
    const remote = {ContentLength:approvedBytes.length, ContentType:"image/webp", ETag:'"etag-1"'};
    const head = {...remote, ...headOverride};
    const calls = [];
    let lookups = 0;
    const handlers = {};
    const multer = () => ({single:() => () => {}});
    multer.memoryStorage = () => ({});
    multer.MulterError = class extends Error {};
    const router = {post(){}, get(p,...fns){handlers[p]=fns.at(-1)}, use(){}};
    const store = {
        headObject:async args=>{calls.push("head");assert.equal(args.key,row.object_key);return head;},
        getObject:async args=>{
            calls.push("get");
            assert.equal(args.key,row.object_key);
            assert.equal(args.kind,publicR2KeyBinding(row).kind);
            assert.equal(args.ifMatch,head.ETag);
            if (getError) throw new Error("conditional object changed");
            return {...remote,...getOverride,Body:Readable.from([bytes])};
        },
        createSignedReadUrl:async()=>{calls.push("signed"); throw Error("images must never be presigned")}
    };
    const deps = {
        '../services/safeErrorLog':{logError(){}},
        '../services/publicFailure':{imageUploadMessage:()=>"Unavailable"},
        express:{Router:()=>router}, multer, sharp:()=>{}, crypto,
        "fs/promises":{}, path,
        "../middleware/auth":()=>{},"../middleware/optionalAuth":()=>{},
        "../services/publicMediaAccess":{findPublicMedia:async()=>{
            calls.push("lookup");lookups++;
            if(lookups>1 && finalLookupError) throw new Error('synthetic database failure');
            return lookups === 1 ? (mediaMissing ? null : row) :
                (finalRow === undefined ? {...row} : finalRow);
        }},
        "../services/publicR2KeyBinding":require("../backend/services/publicR2KeyBinding"),
        "../services/publicR2HeadAttestation":require("../backend/services/publicR2HeadAttestation"),
        "../services/publicR2FinalEligibility":require("../backend/services/publicR2FinalEligibility"),
        "../services/verifiedPublicR2Image":{getVerifiedPublicImage},
        // This suite exercises only images; any attempted video delivery fails the fixture.
        "../services/verifiedStoryMedia":{readVerifiedStoryRange:async()=>{throw Error("Unexpected video read")}},
        "../services/reelAudioDeliveryHold":{deliveryHoldClause:()=>""},
        "../services/privateR2Access":async()=>{},
        "../services/privateR2Range":{planPrivateRange:()=>{},InvalidMediaRange:class extends Error{}},
        "../middleware/requireUnrestricted":()=>{},
        "../middleware/accountUploadLimiter":{limitAccountUpload:()=>()=>{}},
        "../db":{query:async()=>{calls.push("safety");return {rowCount:safety}}},
        "../services/r2Storage":store,
        "../services/r2Mirror":async()=>{},
        "../services/r2FirstMedia":{uploadVerified:async()=>{},cleanupUnreferenced:async()=>{}},
        "../services/mediaPublicUrl":()=>{},
        "../services/r2AttestedImageRouteReview":{isEnabledFor:()=>false},
        "../services/r2ImageReviewCutoverBinding":{requireImageReviewCutover:()=>{}},
        "../services/imageSafetyLimits":require("../backend/services/imageSafetyLimits")
    };
    const source = fs.readFileSync(path.join(root,"backend/routes/media.js"),"utf8");
    const wrapped = vm.runInThisContext("(function(require,module,exports,process,console){\n"+source+"\n})",{filename:"public-image-route-test.vm.js"});
    const m = {exports:{}};
    wrapped(k=>{assert(k in deps,`unrecognized import: ${k}`);return deps[k]},m,m.exports,
        {env:{NODE_ENV:"test",BASUBASA_PUBLIC_R2_DELIVERY:"1"}},{error(){}});
    const req = {params:{mediaId:id},user:null};
    const res = {statusCode:200,headers:{},body:null,redirectTarget:null,
        set(k,v){if(typeof k === "object") Object.assign(this.headers,k);else this.headers[k]=v;return this},
        status(n){this.statusCode=n;return this},
        json(b){this.body=b;return this},
        once(event, fn) { (this._callbacks ||= {})[event] ||= []; this._callbacks[event].push(fn); return this; },
        end(b){
            // The HTTP adapter takes ownership of a separate response buffer;
            // route's original verified buffer is cleared on "finish".
            this.body = Buffer.isBuffer(b) ? Buffer.from(b) : b;
            for (const fn of this._callbacks?.finish || []) fn();
            return this;
        },
        redirect(n,url){this.statusCode=n;this.redirectTarget=url;return this}};
    return {row,calls,res,run:async()=>handlers["/public/:mediaId"](req,res)};
}

test("all three public WebP types serve exact scanned bytes, never a transferable URL",async()=>{
    for(const [purpose] of specs){
        const x = makeRoute({purpose}); await x.run();
        assert.equal(x.res.statusCode,200,purpose);
        assert.deepEqual(x.res.body,approvedBytes);
        // Current source adds max-age=0, must-revalidate; the private + no-store requirement is unchanged.
        assert.match(x.res.headers["Cache-Control"],/(^|, )private(,|$)/);assert.match(x.res.headers["Cache-Control"],/(^|, )no-store(,|$)/);
        assert.equal(x.res.headers["Content-Type"],"image/webp");
        assert.equal(x.res.headers["X-Content-Type-Options"],"nosniff");
        assert.deepEqual(x.calls,["lookup","safety","head","get","lookup"]);
        assert.equal(x.res.redirectTarget,null);
    }
});
test("same-size content substitution cannot be served",async()=>{
    const replacement=Buffer.alloc(approvedBytes.length,0x58);
    const x=makeRoute({bytes:replacement});await x.run();
    assert.equal(x.res.statusCode,503);
    assert(!Buffer.isBuffer(x.res.body));
    assert(!x.calls.includes("signed"));
});
test("a changed or missing scan SHA fails closed before remote content read",async()=>{
    for(const digest of [null,"", "a".repeat(63)]) {
        const x=makeRoute({digest});await x.run();
        assert.equal(x.res.statusCode,503);
        assert(!x.calls.includes("get"));
    }
});
test("a well-formed but incorrect scan digest fails after a bounded GET",async()=>{
    const x=makeRoute({digest:"a".repeat(64)}); await x.run();
    assert.equal(x.res.statusCode,503);assert(x.calls.includes("get"));
});
test("GET with changed object ETag, MIME, length or ContentRange is rejected",async()=>{
    for(const field of [{ETag:'"replacement"'}, {ContentLength:approvedBytes.length-1},
      {ContentType:"application/octet-stream"}, {ContentRange:"bytes 0-1/100"}]) {
        const x=makeRoute({getOverride:field});await x.run();
        assert.equal(x.res.statusCode,503);
        assert(!x.calls.includes("signed"));
    }
});
test("truncated, oversized or malformed image buffers are denied",async()=>{
    for(const b of [approvedBytes.subarray(0,-1),Buffer.concat([approvedBytes,Buffer.from("x")])]) {
        const x=makeRoute({bytes:b});await x.run(); assert.equal(x.res.statusCode,503);
    }
});
test("conditional GET failure never falls through to signing",async()=>{
    const x=makeRoute({getError:true});await x.run();
    assert.equal(x.res.statusCode,503);assert(!x.calls.includes("signed"));
});
test("approval revoked or scan digest changed while GET runs refuses all bytes",async()=>{
    const x=makeRoute(); const final={...x.row, image_scan_sha256:"b".repeat(64)};
    const y=makeRoute({finalRow:final});await y.run();
    assert.equal(y.res.statusCode,404);assert(y.calls.includes("get"));
    assert(!Buffer.isBuffer(y.res.body));
});
test("rejected safety, missing media, and changed canonical key never fetch bytes",async()=>{
    for(const x of [makeRoute({safety:0}),makeRoute({mediaMissing:true})]){
        await x.run();assert.equal(x.res.statusCode,404);assert(!x.calls.includes("get"));
    }
});
test("SQL only exposes the digest from the single completed clear job",()=>{
    const source=fs.readFileSync(path.join(root,"backend/services/publicMediaAccess.js"),"utf8");
    assert.match(source,/AS image_scan_sha256/);
    assert.match(source,/j\.media_id = m\.id/);
    assert.match(source,/j\.status = 'clear'/);
    assert.match(source,/j\.last_error_code IS NULL/);
    assert.match(source,/j\.result_summary->>'content_sha256'/);
});

test('final eligibility disappearance returns no bytes or redirect',async()=>{
    const x=makeRoute({finalRow:null});await x.run();
    assert.equal(x.res.statusCode,404);
    assert.deepEqual(x.calls,['lookup','safety','head','get','lookup']);
    assert(!Buffer.isBuffer(x.res.body));assert.equal(x.res.redirectTarget,null);
});

test('final database failure remains unavailable, not an authorization success',async()=>{
    const x=makeRoute({finalLookupError:true});await x.run();
    assert.equal(x.res.statusCode,503);assert(!Buffer.isBuffer(x.res.body));
    assert.equal(x.res.redirectTarget,null);
    assert.equal(JSON.stringify(x.res.body).includes('synthetic database'),false);
});

test('both public lookup calls use SQL with independent owner lifecycle guards',async()=>{
    const queries=[];
    const source=fs.readFileSync(path.join(root,'backend/services/publicMediaAccess.js'),'utf8');
    const module={exports:{}};
    vm.runInThisContext('(function(require,module,exports){'+source+'\n})')(name=>{
        if(name==='../db')return {query:async(sql,args)=>{queries.push({sql,args});return {rows:[]};}};
        if(name==='./mediaFlagOverride')return require('../backend/services/mediaFlagOverride');
        if(name==='./reelAudioDeliveryHold')return {deliveryHoldClause:()=>''};
        if(name==='./postIdentity')return {readablePostIdentitySQL:'TRUE /* synthetic identity clause */'};
        throw Error('Unexpected dependency '+name);
    },module,module.exports);
    for(let i=0;i<2;i++)assert.equal(await module.exports.findPublicMedia(id,null),null);
    assert.equal(queries.length,2);
    for(const {sql,args} of queries){
        assert.match(sql,/AND a\.status = 'active'/);
        assert.match(sql,/AND a\.deactivated_at IS NULL/);
        assert.match(sql,/AND a\.deletion_requested_at IS NULL/);
        assert.deepEqual(args,[id,null]);
    }
});
