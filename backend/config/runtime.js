'use strict';
// Pure non-secret configuration validation. Never read or log process.env here.
const ENVIRONMENTS=new Set(['development','test','staging','production']);
function parseEnvironment(value){
  const environment=value===undefined ? 'development' : value;
  if(!ENVIRONMENTS.has(environment))throw new Error('Invalid NODE_ENV configuration');
  return environment;
}
function runtimeConfig({environment,port}={}){
  environment=parseEnvironment(environment);
  const supplied=port===undefined ? '3000' : port;
  if(typeof supplied!=='string' || !/^[1-9][0-9]{0,4}$/.test(supplied) || Number(supplied)>65535)
    throw new Error('Invalid PORT configuration');
  return Object.freeze({environment,port:Number(supplied),host:'127.0.0.1'});
}
function allowsLocalOrigins(environment){
  return ['development','test'].includes(parseEnvironment(environment));
}
module.exports={parseEnvironment,runtimeConfig,allowsLocalOrigins};
