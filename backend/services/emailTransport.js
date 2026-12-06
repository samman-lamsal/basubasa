"use strict";
const { logError } = require('./safeErrorLog');

// One provider per accepted message. Never switch providers after a network
// timeout: the first provider may already have accepted the email.
function primaryProvider() {
    return (process.env.BASUBASA_EMAIL_PROVIDER || "resend").toLowerCase();
}

function sender() {
    return process.env.EMAIL_FROM || "Basubasa <noreply@basubasa.com>";
}

const definitiveThrottle = new Set([
    "ThrottlingException", "TooManyRequestsException", "Throttling", "rate_limit_exceeded"
]);

function isDefiniteThrottle(error) {
    const name = error?.name || error?.code || "";
    const status = error?.statusCode || error?.status || error?.$metadata?.httpStatusCode;
    return definitiveThrottle.has(name) || status === 429;
}

async function deliverViaSes(message, injected = {}) {
    // Lazy load: the production app keeps using Resend before SES is activated.
    const { SESv2Client, SendEmailCommand } = injected.sdk || require("@aws-sdk/client-sesv2");
    const region = process.env.BASUBASA_SES_REGION || "ap-south-1";
    // On this non-AWS VPS, never accidentally reuse Cloudflare R2 credentials
    // or pick up an unintended AWS default credential chain.
    const accessKeyId = process.env.BASUBASA_SES_ACCESS_KEY_ID;
    const secretAccessKey = process.env.BASUBASA_SES_SECRET_ACCESS_KEY;
    if (!injected.client && (!accessKeyId || !secretAccessKey)) {
        throw Object.assign(new Error("SES_CREDENTIALS_NOT_CONFIGURED"), { code: "CONFIG_MISSING" });
    }
    const client = injected.client || new SESv2Client({
        region, maxAttempts: 1,
        credentials: { accessKeyId, secretAccessKey }
    });
    const input = {
        FromEmailAddress: sender(),
        Destination: { ToAddresses: [message.to] },
        Content: {
            Simple: {
                Subject: { Data: message.subject, Charset: "UTF-8" },
                Body: {
                    Text: { Data: message.text, Charset: "UTF-8" },
                    ...(message.html ? { Html: { Data: message.html, Charset: "UTF-8" } } : {})
                }
            }
        }
    };
    try {
        const response = await client.send(new SendEmailCommand(input));
        if (!response?.MessageId) throw new Error("SES_RESPONSE_UNCONFIRMED");
        return { provider: "ses", id: response.MessageId };
    } finally {
        if (!injected.client) {
            // Cleanup must not change a confirmed receipt into a retry, nor
            // mask the original uncertain/throttled provider outcome.
            try { client.destroy(); }
            catch (error) { logError('api.service', error); }
        }
    }
}

async function deliverViaResend(message, injected = {}) {
    const Resend = injected.Resend || (injected.client ? null : require("resend").Resend);
    if (!injected.client && !process.env.RESEND_API_KEY) {
        throw Object.assign(new Error("RESEND_NOT_CONFIGURED"), { code: "CONFIG_MISSING" });
    }
    const client = injected.client || new Resend(process.env.RESEND_API_KEY);
    const result = await client.emails.send({
        from: sender(), to: message.to, subject: message.subject,
        text: message.text, ...(message.html ? { html: message.html } : {})
    });
    if (result.error) {
        const err = new Error("RESEND_SEND_REJECTED");
        err.name = result.error.name || "ResendApiError";
        err.status = result.error.statusCode ?? result.error.status;
        throw err;
    }
    if (!result.data?.id) throw new Error("RESEND_RESPONSE_UNCONFIRMED");
    return { provider: "resend", id: result.data.id };
}

async function deliver(message, injected = {}) {
    if (process.env.NODE_ENV === "test" && !injected.testMode) {
        return { provider: "test", skipped: true };
    }
    const provider = injected.provider || primaryProvider();
    if (!message || typeof message.to !== "string" || !message.to.includes("@") ||
        typeof message.subject !== "string" || typeof message.text !== "string") {
        throw new TypeError("INVALID_EMAIL_MESSAGE");
    }
    if (provider === "resend") return deliverViaResend(message, injected.resend || {});
    if (provider !== "ses") throw new Error("UNSUPPORTED_EMAIL_PROVIDER");
    try {
        return await deliverViaSes(message, injected.ses || {});
    } catch (error) {
        if (process.env.BASUBASA_EMAIL_FALLBACK_RESEND === "1" && isDefiniteThrottle(error)) {
            // SES rejected this request with throttling; it did not accept it.
            return deliverViaResend(message, injected.resend || {});
        }
        throw error;
    }
}

module.exports = { deliver, isDefiniteThrottle, primaryProvider, sender };
