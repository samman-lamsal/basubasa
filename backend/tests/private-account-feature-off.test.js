"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto"),path=require("node:path"),{Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for(const [key,value] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"}))assert.equal(process.env[key],value);
const pool=new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const root="http://127.0.0.1:3001";
async function api(route,method,data,token){const h={...(token?{Authorization:`Bearer ${token}`}:{})};if(data!==undefined)h["Content-Type"]="application/json";const r=await fetch(root+route,{method,headers:h,...(data===undefined?{}:{body:JSON.stringify(data)})});return {status:r.status,body:await r.json().catch(()=>null)};}
test("feature flag disabled: private mode unavailable by default",async()=>{
 assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
 await pool.query("TRUNCATE TABLE accounts CASCADE");
 try {
  const name="off"+crypto.randomBytes(5).toString("hex"),email=name+"@basubasa.invalid",password="BasubasaFlagOff123!";
  const created=await api("/api/auth/register","POST",{accountType:"normal",username:name,displayName:name,email,password});assert.equal(created.status,201);
  await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[created.body.account.id]);
  const login=await api("/api/auth/login","POST",{email,password});assert.equal(login.status,200);const token=login.body.accessToken;
  const privacy=await api("/api/account-settings/privacy","GET",undefined,token);assert.equal(privacy.status,200);
  assert.equal(privacy.body.privateModeAvailable,false);
  const denied=await api("/api/account-settings/privacy","PATCH",{isPrivate:true},token);assert.equal(denied.status,409);
  const afterward=await api("/api/account-settings/privacy","GET",undefined,token);assert.equal(afterward.body.isPrivate,false);
  console.log("PRODUCTION-DEFAULT FEATURE FLAG: OFF / PRIVATE TOGGLE: BLOCKED");
 }finally{await pool.query("TRUNCATE TABLE accounts CASCADE");await pool.end();}
});
