"use strict";
require("dotenv").config();
const pool = require("../db");
const { parseEvent, applyEvent } = require("../services/emailSesEventProcessor");
const { logError } = require("../services/safeErrorLog");

async function main(injected = {}) {
    if (process.env.NODE_ENV === "test" || process.env.BASUBASA_SES_EVENTS_ENABLED !== "1")
        throw new Error("SES_EVENTS_WORKER_DISABLED");
    const region = process.env.BASUBASA_SES_REGION || "ap-south-1";
    const queueUrl = process.env.BASUBASA_SES_EVENTS_SQS_URL;
    const topicArn = process.env.BASUBASA_SES_SNS_TOPIC_ARN;
    const identityArn = process.env.BASUBASA_SES_IDENTITY_ARN;
    const accessKeyId = process.env.BASUBASA_SES_EVENTS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.BASUBASA_SES_EVENTS_SECRET_ACCESS_KEY;
    if (!queueUrl || !topicArn || !identityArn || !accessKeyId || !secretAccessKey ||
        !queueUrl.startsWith(`https://sqs.${region}.amazonaws.com/`) ||
        !topicArn.startsWith(`arn:aws:sns:${region}:`) ||
        !identityArn.startsWith(`arn:aws:ses:${region}:`)) throw new Error("SES_EVENTS_CONFIGURATION_INCOMPLETE");
    const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } = injected.sdk || require("@aws-sdk/client-sqs");
    const client = injected.client || new SQSClient({ region, maxAttempts: 2, credentials: { accessKeyId, secretAccessKey } });
    let count = 0;
    try {
        const response = await client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl,
            MaxNumberOfMessages: 5, WaitTimeSeconds: 5, VisibilityTimeout: 60 }));
        for (const message of response.Messages || []) {
            try {
                const parsed = parseEvent(message.Body, topicArn, identityArn);
                await applyEvent(injected.pool || pool, parsed);
                await client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
                count++;
            } catch (error) {
                // No delete => retry / DLQ. Do not log email addresses, tokens, or raw SNS payload.
                logError('api.service', error);
            }
        }
    } finally {
        // Close the owned transport even if pool shutdown fails. Injected
        // resources belong to their caller and must not be closed here.
        try { if (!injected.pool) await pool.end(); }
        finally { if (!injected.client) client.destroy(); }
    }
    console.log(`Basubasa SES event messages acknowledged: ${count}`);
}
if (require.main === module) main().catch(error => { logError('api.service', error); process.exitCode=1; });
module.exports = { main };
