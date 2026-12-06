'use strict';
const crypto=require('node:crypto');
// Catalog-only access: no user rows, secrets, defaults or function bodies.
const CATALOG_SQL=`SELECT COALESCE(jsonb_agg(t ORDER BY t.name),'[]'::jsonb) AS catalog FROM (
 SELECT c.relname AS name,c.relkind AS kind,c.relrowsecurity AS rls,
 c.relforcerowsecurity AS force_rls,
 (SELECT COALESCE(jsonb_agg(jsonb_build_object('name',a.attname,
 'type',pg_catalog.format_type(a.atttypid,a.atttypmod),'nullable',NOT a.attnotnull)
 ORDER BY a.attname),'[]'::jsonb) FROM pg_catalog.pg_attribute a
 WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
 (SELECT COALESCE(jsonb_agg(pg_catalog.pg_get_constraintdef(k.oid,true)
 ORDER BY pg_catalog.pg_get_constraintdef(k.oid,true)),'[]'::jsonb)
 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid) AS constraints
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
) t`;
const id=v=>typeof v==='string'&&/^[a-z][a-z0-9_]*$/.test(v);
function normalize(catalog){
  if(!Array.isArray(catalog)||!catalog.length)throw new Error('DSR catalog unavailable');
  const seen=new Set();
  return catalog.map(t=>{
    if(!t||!id(t.name)||seen.has(t.name)||!['r','p','v','m','f'].includes(t.kind)||
      typeof t.rls!=='boolean'||typeof t.force_rls!=='boolean'||!Array.isArray(t.columns)||!t.columns.length||
      !Array.isArray(t.constraints)||t.constraints.some(c=>typeof c!=='string'))throw new Error('DSR invalid catalog table');
    seen.add(t.name);const columns=new Set();
    return {name:t.name,kind:t.kind,rls:t.rls,force_rls:t.force_rls,columns:t.columns.map(c=>{
      if(!c||!id(c.name)||columns.has(c.name)||typeof c.type!=='string'||!c.type||typeof c.nullable!=='boolean')
        throw new Error('DSR invalid catalog column');
      columns.add(c.name);return {name:c.name,type:c.type,nullable:c.nullable};
    }).sort((a,b)=>a.name.localeCompare(b.name)),constraints:[...t.constraints].sort()};
  }).sort((a,b)=>a.name.localeCompare(b.name));
}
function verifySchemaCatalog(expected,observed){
  const a=JSON.stringify(normalize(expected)),b=JSON.stringify(normalize(observed));
  if(a!==b)throw new Error('DSR database schema drift');
  return crypto.createHash('sha256').update(b).digest('hex');
}
module.exports={CATALOG_SQL,normalize,verifySchemaCatalog};
