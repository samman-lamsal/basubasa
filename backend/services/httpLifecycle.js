'use strict';
// Owns HTTP shutdown only. No database imports, secrets or worker activation.
function configureHttpLifecycle(server,{closeResources,signals=process,
    exit=code=>process.exit(code),schedule=setTimeout,cancel=clearTimeout}={}){
  if(!server || typeof server.close!=='function' || typeof closeResources!=='function')
    throw new TypeError('HTTP server and explicit resource cleanup required');
  server.headersTimeout=60_000;
  server.requestTimeout=300_000;
  server.keepAliveTimeout=5_000;
  server.maxRequestsPerSocket=1_000;
  let stopping=false,finished=false,timer;
  function finish(code){
    if(finished)return;finished=true;cancel(timer);
    signals.removeListener('SIGTERM',shutdown);signals.removeListener('SIGINT',shutdown);
    exit(code);
  }
  function shutdown(){
    if(stopping)return;stopping=true;
    timer=schedule(()=>{
      if(finished)return;
      try{server.closeAllConnections?.();}catch(_){/* deadline still enforced */}
      finish(1);
    },30_000);
    try{
      server.close(error=>{
        if(finished)return;
        if(error){finish(1);return;}
        Promise.resolve().then(closeResources).then(()=>finish(0),()=>finish(1));
      });
      server.closeIdleConnections?.();
    }catch(_){finish(1);}
  }
  signals.on('SIGTERM',shutdown);signals.on('SIGINT',shutdown);
  return Object.freeze({shutdown,isStopping:()=>stopping});
}
module.exports={configureHttpLifecycle};
