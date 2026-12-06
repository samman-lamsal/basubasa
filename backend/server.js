'use strict';
const {createApp}=require('./app');

// Importing this module is inert. Production startup remains node server.js.
function start() {
    // Refuse known-vulnerable/unsupported runtime lines before configuration,
    // database imports or listening. No environment switch can bypass this.
    require('./services/runtimeSecurity').assertRuntimeSecurity(process.versions.node);
    require('dotenv').config();
    const config=require('./config/runtime').runtimeConfig({
        environment:process.env.NODE_ENV,port:process.env.PORT});
    const pool=require('./db');
    const app=createApp({pool,environment:config.environment});
    const server=app.listen(config.port,config.host,()=>{
        console.log(`SocialApp API running on port ${config.port}`);
    });
    require('./services/httpLifecycle').configureHttpLifecycle(server,{
        closeResources:async()=>{
            // Do not invent an alternative DB adapter cleanup contract.
            if(typeof pool.end!=='function')throw new Error('Database cleanup interface unavailable');
            await pool.end();
        }
    });
    return server;
}
if(require.main===module)start();
module.exports={createApp,start};
