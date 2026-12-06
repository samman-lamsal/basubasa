'use strict';
const {randomUUID}=require('node:crypto');
const {performance}=require('node:perf_hooks');

// Server-generated correlation only. Never trust or log client tracing headers,
// URLs, account IDs, bodies, cookies, tokens, IP addresses or SQL.
function createRequestTrace({emit=record=>console.info(JSON.stringify(record)),now=()=>performance.now()}={}) {
    return function requestTrace(req,res,next) {
        const requestId=randomUUID(),start=now();let recorded=false;
        req.requestId=requestId;res.set('X-Request-ID',requestId);
        function record(aborted) {
            if(recorded)return;recorded=true;
            const duration=now()-start;
            const method=['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(req.method)?req.method:'OTHER';
            try {emit({event:'http.response',requestId,method,status:res.statusCode,
                durationMs:Number.isFinite(duration)?Math.max(0,Math.round(duration)):null,aborted});} catch (_) { /* logging cannot break delivery */ }
        }
        res.once('finish',()=>record(false));
        res.once('close',()=>record(!res.writableFinished));
        next();
    };
}
module.exports=createRequestTrace();
module.exports.createRequestTrace=createRequestTrace;
