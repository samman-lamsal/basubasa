'use strict';
// Reviewed floor from the official 2026-11-11 Node security release (16 CVEs; 22.23.5 / 24.22.3 / 26.13.1).
// Not a claim that later advisories are covered. Unknown release lines and
// prereleases require review rather than an environment-variable bypass.
const FLOORS=Object.freeze({22:Object.freeze([23,5]),24:Object.freeze([22,3]),26:Object.freeze([13,1])});
function assertRuntimeSecurity(version){
 const match=typeof version==='string'&&/^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
 const parts=match?match.slice(1).map(Number):[];
 const floor=FLOORS[parts[0]];
 if(!floor||match[0]!==version||parts.some(n=>!Number.isSafeInteger(n))||
    parts[1]<floor[0]||(parts[1]===floor[0]&&parts[2]<floor[1])){
  const e=new Error('A reviewed security-patched Node.js runtime is required');
  e.code='NODE_SECURITY_UPDATE_REQUIRED';throw e;
 }
 return true;
}
module.exports={assertRuntimeSecurity};
