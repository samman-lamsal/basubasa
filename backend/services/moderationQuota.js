"use strict";

const pool = require("../db");

// Initial conservative limit. Change only after reviewing usage.
const DAILY_LIMIT = 100;

async function reserveModerationRequest() {
    // Atomic reservation: works across multiple worker processes.
    // UTC dates automatically start a new allowance each day.
    const result = await pool.query(
        `INSERT INTO public.media_safety_api_usage (
            usage_day,
            requests_reserved
        )
        VALUES (
            (NOW() AT TIME ZONE 'UTC')::date,
            1
        )
        ON CONFLICT (usage_day)
        DO UPDATE SET
            requests_reserved =
                media_safety_api_usage.requests_reserved + 1,
            updated_at = NOW()
        WHERE media_safety_api_usage.requests_reserved < $1
        RETURNING requests_reserved`,
        [DAILY_LIMIT]
    );

    if (result.rowCount !== 1) {
        const error = new Error(
            "Daily AI moderation request limit reached"
        );
        error.code = "DailyModerationCapReached";
        throw error;
    }

    return {
        reserved: Number(result.rows[0].requests_reserved),
        limit: DAILY_LIMIT
    };
}

module.exports = {
    reserveModerationRequest,
    DAILY_LIMIT
};
