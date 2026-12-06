"use strict";
const crypto = require("node:crypto");
const { normalizeEmail, recipientHash } = require("./emailSuppression");

const MAX_BYTES = 128 * 1024;
function parseEvent(body, expectedTopicArn, expectedSesIdentityArn) {
    if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_BYTES) throw new Error("INVALID_SNS_SIZE");
    // Only supported path: SES -> SNS (non-raw) -> SQS. Never expose a public SNS HTTP endpoint.
    const envelope = JSON.parse(body);
    if (envelope.Type !== "Notification" || envelope.TopicArn !== expectedTopicArn ||
        typeof envelope.Message !== "string" || envelope.Message.length > MAX_BYTES) {
        throw new Error("UNTRUSTED_SNS_ENVELOPE");
    }
    const event = JSON.parse(envelope.Message);
    // SES publishes one-off subscription setup notices without a `mail` receipt.
    // Accept only the exact expected SES->SNS setup text; never suppress a recipient.
    if (event?.notificationType === "AmazonSnsSubscriptionSucceeded") {
        const domain = expectedSesIdentityArn.split(":identity/")[1];
        const noticeTypes = ["Bounce", "Complaint"];
        const trustedSetup = typeof domain === "string" &&
            noticeTypes.some(kind => event.message ===
                `You have successfully subscribed your Amazon SNS topic '${expectedTopicArn}' to receive '${kind}' notifications from Amazon SES for identity '${domain}'.`);
        if (!trustedSetup) throw new Error("UNTRUSTED_SES_SETUP_NOTICE");
        return { type: "ignored", reason: "ses-subscription-setup" };
    }
    if (event?.mail?.sourceArn !== expectedSesIdentityArn ||
        typeof event?.mail?.messageId !== "string" ||
        !/^[\w-]{8,256}$/.test(event.mail.messageId)) {
        throw new Error("UNTRUSTED_SES_IDENTITY_OR_MESSAGE");
    }
    const type = event.eventType || event.notificationType;
    if (type !== "Bounce" && type !== "Complaint") return { type: "ignored" };
    if (type === "Bounce" && event.bounce?.bounceType !== "Permanent") return { type: "ignored" };
    const recipients = type === "Bounce" ? event.bounce?.bouncedRecipients : event.complaint?.complainedRecipients;
    if (!Array.isArray(recipients) || recipients.length < 1 || recipients.length > 100) throw new Error("INVALID_SES_RECIPIENT_LIST");
    const emails = Array.from(new Set(recipients.map(r => normalizeEmail(r.emailAddress))));
    return { type: type === "Bounce" ? "bounce" : "complaint", emails,
        providerMessageId: event.mail.messageId,
        fingerprint: crypto.createHash("sha256").update(`${envelope.TopicArn}:${envelope.MessageId || ""}:${envelope.Message}`).digest("hex") };
}
async function applyEvent(pool, parsed) {
    if (parsed.type === "ignored") return { ignored: true, affected: 0 };
    const client = await pool.connect();
    let affected = 0;
    let commitAttempted = false;
    let discardReason;
    try {
        await client.query("BEGIN");
        for (const email of parsed.emails) {
            // Verify it was truly sent by this application, not just received on the queue.
            const matched = await client.query(
                `SELECT id FROM public.basubasa_email_outbox
                 WHERE provider='ses' AND provider_message_id=$1 AND lower(recipient)=$2
                 LIMIT 1 FOR UPDATE`, [parsed.providerMessageId, email]);
            if (!matched.rowCount) throw new Error("UNMATCHED_SES_RECEIPT_RETRY_OR_DLQ");
            const hash = recipientHash(email);
            await client.query(
                `INSERT INTO public.basubasa_email_suppression
                   (recipient_hash, reason, source_message_id, event_fingerprint)
                 VALUES ($1,$2,$3,$4)
                 ON CONFLICT (recipient_hash) DO UPDATE
                 SET reason=CASE WHEN public.basubasa_email_suppression.reason='complaint'
                        THEN 'complaint' ELSE EXCLUDED.reason END,
                     last_seen_at=now(), source_message_id=EXCLUDED.source_message_id,
                     event_fingerprint=EXCLUDED.event_fingerprint`,
                [hash, parsed.type, parsed.providerMessageId, parsed.fingerprint]);
            // Never send any already-queued messages to a suppressed address.
            await client.query(
                `UPDATE public.basubasa_email_outbox
                 SET state='cancelled', error_class='RECIPIENT_SUPPRESSED'
                 WHERE lower(recipient)=$1 AND state='queued'`, [email]);
            await client.query(
                `UPDATE public.basubasa_email_outbox
                 SET delivery_outcome=$3
                 WHERE provider='ses' AND provider_message_id=$1 AND lower(recipient)=$2`,
                [parsed.providerMessageId, email, parsed.type]);
            affected++;
        }
        commitAttempted = true;
        await client.query("COMMIT");
        return { ignored: false, affected };
    } catch (error) {
        // Do not acknowledge an event whose commit was not confirmed. A
        // subsequent rollback cannot establish the outcome of a failed commit.
        if (commitAttempted) discardReason = error;
        try { await client.query("ROLLBACK"); }
        catch (rollbackError) { discardReason = rollbackError; }
        throw error;
    } finally { client.release(discardReason); }
}
module.exports = { parseEvent, applyEvent };
