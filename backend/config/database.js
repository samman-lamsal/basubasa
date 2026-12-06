'use strict';

// Pure validation; diagnostics contain setting names, never values or secrets.
function boundedInteger(env, name, fallback, minimum, maximum) {
    const value = env[name] === undefined ? String(fallback) : env[name];
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) ||
        !Number.isSafeInteger(Number(value)) || Number(value) < minimum || Number(value) > maximum) {
        throw new Error(`Invalid ${name} configuration`);
    }
    return Number(value);
}

function databaseConfig(env) {
    for (const name of ['DB_HOST', 'DB_NAME', 'DB_USER']) {
        if (typeof env[name] !== 'string' || !env[name].trim() || /[\r\n\0]/.test(env[name])) {
            throw new Error(`Explicit ${name} configuration required`);
        }
    }
    return {
        host: env.DB_HOST, database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD,
        port: boundedInteger(env, 'DB_PORT', 5432, 1, 65535),
        max: boundedInteger(env, 'DB_POOL_MAX', 10, 1, 10),
        connectionTimeoutMillis: boundedInteger(env, 'DB_CONNECTION_TIMEOUT_MS', 5000, 100, 30000),
        idleTimeoutMillis: boundedInteger(env, 'DB_IDLE_TIMEOUT_MS', 10000, 1000, 60000),
        statement_timeout: boundedInteger(env, 'DB_STATEMENT_TIMEOUT_MS', 30000, 1000, 120000),
        application_name: 'basubasa-backend'
    };
}

module.exports = { databaseConfig };
