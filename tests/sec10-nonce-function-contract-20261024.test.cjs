'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'../backend/migrations/20261024_sec10_bounded_collector_nonce_cleanup.sql');
test('forward-only replacement constrains SECURITY DEFINER to 100 locked rows',()=>{
 const sql=fs.readFileSync(file,'utf8');
 assert.match(sql,/CREATE OR REPLACE FUNCTION public\.basubasa_cleanup_expired_nonces\(\)/);
 assert.match(sql,/LIMIT 100\s+FOR UPDATE SKIP LOCKED/i);
 assert.match(sql,/DELETE FROM public\.basubasa_collector_nonces n USING target/);
 assert.doesNotMatch(sql,/\bGRANT\s+(?:ALL|UPDATE|DELETE)\b/i);
 assert.doesNotMatch(sql,/\bDROP\s+(?:TABLE|FUNCTION)\b/i);
 assert.match(sql,/BEGIN;[\s\S]*COMMIT;/);
});
