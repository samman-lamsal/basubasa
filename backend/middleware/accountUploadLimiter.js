"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');


const pool = require("../db");

const LIMITS = Object.freeze({
    image: 20,
    avatar: 10,
    reel: 3
});

const HOUR_START = `
    date_trunc(
        'hour',
        NOW() AT TIME ZONE 'UTC'
    ) AT TIME ZONE 'UTC'
`;

async function reserveUploadAttempt(
    accountId,
    kind,
    client = pool
) {
    const limit = LIMITS[kind];

    if (!limit) {
        throw new Error("UnsupportedUploadKind");
    }

    const result = await client.query(`
        INSERT INTO public.basubasa_upload_rate_counters AS c (
            account_id,
            upload_kind,
            window_start,
            attempts,
            updated_at
        )
        VALUES (
            $1,
            $2,
            ${HOUR_START},
            1,
            NOW()
        )
        ON CONFLICT (account_id, upload_kind)
        DO UPDATE SET
            attempts = CASE
                WHEN c.window_start < ${HOUR_START}
                THEN 1
                ELSE c.attempts + 1
            END,
            window_start = ${HOUR_START},
            updated_at = NOW()
        WHERE
            c.window_start < ${HOUR_START}
            OR c.attempts < $3
        RETURNING attempts
    `, [accountId, kind, limit]);

    return result.rowCount === 1;
}

function retryAfterSeconds() {
    const HOUR_MS = 3600000;

    return Math.max(
        1,
        Math.ceil(
            (HOUR_MS - Date.now() % HOUR_MS) / 1000
        )
    );
}

function limitAccountUpload(kind) {
    if (!LIMITS[kind]) {
        throw new Error("Invalid upload limit type");
    }

    return async function accountUploadLimiter(req, res, next) {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: "Authentication required"
            });
        }

        try {
            const allowed = await reserveUploadAttempt(
                req.user.id,
                kind
            );

            if (!allowed) {
                res.set(
                    "Retry-After",
                    String(retryAfterSeconds())
                );

                res.set("Cache-Control", "no-store");

                return res.status(429).json({
                    success: false,
                    error:
                        "Upload limit reached. Please try again later.",
                    uploadType: kind,
                    limitPerHour: LIMITS[kind]
                });
            }

            return next();

        } catch (error) {
            logFailureSafely('api.middleware',
                "Account upload limiter failed:",
                error.code || error.name
            );

            res.set("Retry-After", "30");

            return res.status(503).json({
                success: false,
                error:
                    "Upload service temporarily unavailable. Please retry."
            });
        }
    };
}

module.exports = {
    limitAccountUpload,
    reserveUploadAttempt,
    LIMITS
};
