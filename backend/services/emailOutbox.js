"use strict";
const crypto = require("node:crypto");

const KINDS = new Set(["verification", "password-reset", "email-change-proof", "email-change-notice"]);

function queueEnabled() {
    // Don't alter existing integration-test behavior; production opt-in only.
    return process.env.NODE_ENV !== "test" && process.env.BASUBASA_EMAIL_OUTBOX_ENABLED === "1";
}
function getKey() {
    const raw = process.env.BASUBASA_EMAIL_OUTBOX_KEY || "";
    const key = Buffer.from(raw, "base64");
    if (!/^[A-Za-z0-9+/]{43}=$/.test(raw) || key.length !== 32 || key.toString("base64") !== raw) {
        throw new Error("INVALID_EMAIL_OUTBOX_KEY: base64-encoded 32-byte key required");
    }
    return key;
}
function encrypt(payload) {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), nonce);
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { nonce, encrypted, tag: cipher.getAuthTag() };
}
function decrypt(row) {
    const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), row.nonce);
    decipher.setAuthTag(row.tag);
    return JSON.parse(Buffer.concat([decipher.update(row.payload_encrypted), decipher.final()]).toString("utf8"));
}
function tokenHash(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}
async function queueEmailTx(client, kind, accountId, recipient, payload) {
    if (!queueEnabled()) throw new Error("EMAIL_OUTBOX_FEATURE_DISABLED");
    if (!KINDS.has(kind) || !recipient || !accountId) throw new Error("INVALID_OUTBOX_EMAIL");
    const { encrypted, tag, nonce } = encrypt(payload);
    const dedupe = payload.token ? `${kind}:${tokenHash(payload.token)}` :
        `${kind}:${crypto.randomUUID()}`;
    await client.query(
        `INSERT INTO public.basubasa_email_outbox
          (account_id, kind, recipient, payload_encrypted, nonce, tag, dedupe_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (dedupe_key) DO NOTHING`,
        [accountId, kind, recipient, encrypted, nonce, tag, dedupe]
    );
}
module.exports = { queueEnabled, getKey, encrypt, decrypt, tokenHash, queueEmailTx };
