"use strict";
const crypto = require("node:crypto");
const { getKey } = require("./emailOutbox");
function normalizeEmail(email) {
    if (typeof email !== "string") throw new TypeError("INVALID_EMAIL");
    const value = email.trim().toLowerCase();
    if (!value || value.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new TypeError("INVALID_EMAIL");
    return value;
}
function recipientHash(email) {
    // Domain-separated key so the AES-GCM key is not used directly for HMAC.
    const key = Buffer.from(crypto.hkdfSync("sha256", getKey(), "Basubasa SES suppression v1", "recipient-hmac-sha256", 32));
    return crypto.createHmac("sha256", key).update(normalizeEmail(email)).digest("hex");
}
async function isSuppressed(client, email) {
    const result = await client.query("SELECT 1 FROM public.basubasa_email_suppression WHERE recipient_hash=$1", [recipientHash(email)]);
    return result.rowCount > 0;
}
module.exports = { normalizeEmail, recipientHash, isSuppressed };
