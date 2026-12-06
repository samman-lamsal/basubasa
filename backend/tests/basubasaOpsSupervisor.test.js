"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const policy = require("../services/basubasaOpsPolicy");
const base = path.join(__dirname, "..");
const fake = (overrides={}) => ({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",...overrides});

test("allowed modes only",()=>{
 for(const mode of policy.VALID_MODES)assert.equal(policy.validateMode([mode]),mode);
 for(const bad of [[],["--once","--loop"],["--execute"],["--publish"],["--status", "--foo"]])assert.throws(()=>policy.validateMode(bad));
});
test("production, paths and remote databases refused",()=>{
 for (const env of [fake({NODE_ENV:"production"}),fake({DB_NAME:"socialapp_db"}),fake({DB_HOST:"127.0.0.1"})])
  assert.throws(()=>policy.verifyStaging({env,realRoot:policy.ROOT,mode:"--status"}));
 assert.throws(()=>policy.verifyStaging({env:fake(),realRoot:"/var/www/socialapp",mode:"--status"}));
});
test("state-changing modes disabled without full explicit gates",()=>{
 assert.doesNotThrow(()=>policy.verifyStaging({env:fake(),realRoot:policy.ROOT,mode:"--status"}));
 for (const mode of ["--once","--loop"])assert.throws(()=>policy.verifyStaging({env:fake(),realRoot:policy.ROOT,mode}));
});
test("publishing and physical deletion always disallowed",()=>{
 const allow=fake({BASUBASA_OPS_STAGING_MEDIA_WORKER_ENABLED:"1",BASUBASA_OPS_ALLOW_PAID_MODERATION:"1",
 BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW:"1",BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED:"1"});
 assert.doesNotThrow(()=>policy.verifyStaging({env:allow,realRoot:policy.ROOT,mode:"--once"}));
 for (const name of ["BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED","BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE"])
  assert.throws(()=>policy.verifyStaging({env:{...allow,[name]:"1"},realRoot:policy.ROOT,mode:"--loop"}));
});
test("source DB pool validated separately",()=>{
 policy.verifySourcePool({database:"socialapp_test",host:"/var/run/postgresql"});
 assert.throws(()=>policy.verifySourcePool({database:"socialapp_db",host:"/var/run/postgresql"}));
});
test("fair selection, no work, and count validation",()=>{
 assert.equal(policy.chooseKind({image:0,video:0}),null);
 assert.equal(policy.chooseKind({image:2,video:2}),"video");
 assert.equal(policy.chooseKind({image:2,video:2},"video"),"image");
 assert.equal(policy.chooseKind({image:1,video:0}),"image");
 assert.throws(()=>policy.chooseKind({image:-1,video:0}));
});
test("poll interval restricted",()=>{
 assert.equal(policy.verifyPollSeconds(undefined),60);
 for(const n of ["0","1","29","601","oops","NaN","40.5"])
  assert.throws(()=>policy.verifyPollSeconds(n));
});
test("no HTTP/queue publication/cleanup side effects on module import",()=>{
 const runner=fs.readFileSync(path.join(base,"scripts/basubasaOpsSupervisor.js"),"utf8");
 assert.match(runner,/if \(require\.main === module\)/);
 assert.doesNotMatch(runner,/publishApprovedMutedReel|runAudioWorkflowStep|removeStoredObject|--execute/);
 assert.match(runner,/pg_try_advisory_lock/);
 assert.match(runner,/SIGTERM/);
 assert.match(runner,/BEGIN READ ONLY/);
});
