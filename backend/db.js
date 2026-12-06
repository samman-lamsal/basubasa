require("dotenv").config();

const { Pool } = require("pg");
const { databaseConfig } = require("./config/database");
const { logError } = require("./services/safeErrorLog");

const pool = new Pool(databaseConfig(process.env));

pool.on("error", (err) => {
    logError('api.service', err);
});

module.exports = pool;
