"use strict";

const { reserveModerationRequest } = require("./moderationQuota");

const fs = require("node:fs");
const path = require("node:path");

const API_URL = "https://api.openai.com/v1/moderations";
const MODEL = "omni-moderation-latest";
const MAX_IMAGE_BYTES = 8_000_000;
const MAX_TEXT_LENGTH = 12000;

// These are the safety categories returned by omni-moderation-latest.
// Missing, null, or non-boolean values must never become an automatic clear.
// Extra future categories are allowed only if their values are booleans.
const REQUIRED_CATEGORIES = Object.freeze([
    "harassment", "harassment/threatening",
    "hate", "hate/threatening",
    "illicit", "illicit/violent",
    "self-harm", "self-harm/intent", "self-harm/instructions",
    "sexual", "sexual/minors",
    "violence", "violence/graphic"
]);

function parseModerationResponse(data) {
    const validEnvelope = data && typeof data === "object" &&
        !Array.isArray(data) &&
        typeof data.model === "string" &&
        data.model.trim().length > 0 &&
        Array.isArray(data.results) && data.results.length === 1;
    const result = validEnvelope ? data.results[0] : null;
    const categories = result?.categories;

    if (!result || typeof result.flagged !== "boolean" ||
        !categories || typeof categories !== "object" ||
        Array.isArray(categories) ||
        !REQUIRED_CATEGORIES.every(name =>
            Object.prototype.hasOwnProperty.call(categories, name) &&
            typeof categories[name] === "boolean") ||
        !Object.values(categories).every(value => typeof value === "boolean")) {
        throw new Error("Invalid moderation response");
    }

    const needsReview = result.flagged ||
        Object.values(categories).some(value => value === true);

    return {
        model: data.model,
        flagged: result.flagged,
        categories,
        categoryScores: result.category_scores || {},
        decision: needsReview ? "review" : "candidate_clear"
    };
}

function getApiKey() {
    // Production scanner: the key arrives via the systemd EnvironmentFile (0640 root:basubasa-scan), so a code
    // redeploy cannot wipe it and the API process never sees it. The legacy file path stays as a fallback.
    const fromEnv = process.env.BASUBASA_OPENAI_MODERATION_API_KEY;
    if (fromEnv !== undefined) {
        const key = fromEnv.trim();
        if (!/^sk-[A-Za-z0-9_-]{16,}$/.test(key)) throw new Error("Moderation credentials unavailable");
        return key;
    }
    const filename = path.resolve(
        __dirname, "../.env.moderation"
    );

    const content = fs.readFileSync(filename, "utf8");

    const line = content.split(/\r?\n/).find(
        item => item.startsWith(
            "BASUBASA_OPENAI_MODERATION_API_KEY="
        )
    );

    const key = line?.split("=")[1]?.trim();

    if (!key || !/^sk-[A-Za-z0-9_-]{16,}$/.test(key)) {
        throw new Error("Moderation credentials unavailable");
    }

    return key;
}

async function requestModeration(input, fetchImpl = fetch) {

    // Fail closed if the quota database is unavailable
    // or today's daily allowance is exhausted.
    await reserveModerationRequest();

    const response = await fetchImpl(API_URL, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${getApiKey()}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            model: MODEL,
            input
        }),
        signal: AbortSignal.timeout(20000),
        redirect: "error"
    });

    if (!response.ok) {
        throw new Error(
            `Moderation service HTTP ${response.status}`
        );
    }

    return parseModerationResponse(await response.json());
}

async function moderateText(text, options = {}) {
    if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > MAX_TEXT_LENGTH
    ) {
        throw new Error("Invalid moderation text input");
    }

    return requestModeration(
        text,
        options.fetchImpl || fetch
    );
}

async function moderateImageBuffer(
    buffer,
    mimeType,
    options = {}
) {
    if (
        !Buffer.isBuffer(buffer) ||
        buffer.length === 0 ||
        buffer.length > MAX_IMAGE_BYTES
    ) {
        throw new Error("Invalid moderation image size");
    }

    const supported = [
        "image/jpeg",
        "image/png",
        "image/webp"
    ];

    if (!supported.includes(mimeType)) {
        throw new Error("Unsupported moderation image type");
    }

    const validSignature =
        (
            mimeType === "image/jpeg" &&
            buffer[0] === 0xff &&
            buffer[1] === 0xd8 &&
            buffer[2] === 0xff
        ) ||
        (
            mimeType === "image/png" &&
            buffer.subarray(0, 8).equals(
                Buffer.from("89504e470d0a1a0a", "hex")
            )
        ) ||
        (
            mimeType === "image/webp" &&
            buffer.toString("ascii", 0, 4) === "RIFF" &&
            buffer.toString("ascii", 8, 12) === "WEBP"
        );

    if (!validSignature) {
        throw new Error("Invalid image signature");
    }

    const imageUrl =
        `data:${mimeType};base64,${buffer.toString("base64")}`;

    return requestModeration([
        {
            type: "image_url",
            image_url: {
                url: imageUrl
            }
        }
    ], options.fetchImpl || fetch);
}

module.exports = {
    moderateText,
    moderateImageBuffer,
    parseModerationResponse
};
