"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { parseEvent, applyEvent } = require("../services/emailSesEventProcessor");
const { recipientHash, normalizeEmail } = require("../services/emailSuppression");
const topic = "arn:aws:sns:ap-south-1:123456789012:basubasa-ses-events";
const identity = "arn:aws:ses:ap-south-1:123456789012:identity/basubasa.com";
const msgId = "0123456789abcdef0123456789abcdef";
const recipient = "test@example.invalid";
const savedKey = process.env.BASUBASA_EMAIL_OUTBOX_KEY;
process.env.BASUBASA_EMAIL_OUTBOX_KEY = crypto.randomBytes(32).toString("base64");
function body(kind, fields={}) {
    const e = { notificationType:kind, mail: { sourceArn:identity, messageId:msgId },
        bounce: { bounceType: "Permanent", bouncedRecipients:[{emailAddress:recipient}] },
        complaint: { complainedRecipients:[{emailAddress:recipient}] }, ...fields };
    return JSON.stringify({ Type: "Notification", TopicArn:topic, MessageId:"test-msg-1", Message:JSON.stringify(e) });
}
test("suppression hashes normalized addresses without plaintext", () => {
    assert.equal(normalizeEmail(" TEST@Example.Invalid "), recipient);
    assert.equal(recipientHash("TEST@EXAMPLE.INVALID"), recipientHash(recipient));
    assert.match(recipientHash(recipient), /^[0-9a-f]{64}$/);
    assert.ok(!recipientHash(recipient).includes("test"));
    assert.throws(() => normalizeEmail("not an email"), /INVALID_EMAIL/);
});
test("SES permanent bounce parser accepts a bound identity and topic", () => {
    const parsed = parseEvent(body("Bounce"), topic, identity);
    assert.equal(parsed.type,"bounce"); assert.deepEqual(parsed.emails,[recipient]);
    assert.equal(parsed.providerMessageId,msgId);
});
test("SES complaint parser accepts event publishing format", () => {
    const event=JSON.parse(JSON.parse(body("Complaint")).Message);
    delete event.notificationType; event.eventType="Complaint";
    const sns=JSON.parse(body("Complaint"));sns.Message=JSON.stringify(event);
    assert.equal(parseEvent(JSON.stringify(sns),topic,identity).type,"complaint");
});
test("SES transient bounce and delivery do not cause suppression", () => {
    assert.equal(parseEvent(body("Bounce",{bounce:{bounceType:"Transient"}}),topic,identity).type,"ignored");
    assert.equal(parseEvent(body("Delivery"),topic,identity).type,"ignored");
});
test("Reject unknown SNS topic and spoofed SES identity", () => {
    assert.throws(() => parseEvent(body("Bounce"),"arn:aws:sns:ap-south-1:1:other", identity));
    assert.throws(() => parseEvent(body("Bounce"),topic,"arn:aws:ses:ap-south-1:1:identity/other.com"));
});
test("Reject malformed, raw SNS and oversized messages", () => {
    assert.throws(() => parseEvent(JSON.stringify(JSON.parse(body("Bounce")).Message),topic,identity));
    assert.throws(() => parseEvent("not-json",topic,identity));
    assert.throws(() => parseEvent("x".repeat(130000),topic,identity));
});
test("Complaint journal update and pending job suppression are transactional",async () => {
    const statements=[];let committed=false;
    const pool={ async connect(){return {release(){},async query(q,p){statements.push([q,p]);
        if (q.includes("SELECT id FROM public.basubasa_email_outbox"))return { rowCount:1, rows:[{id:12}] };
        if (q === "COMMIT")committed=true;
        return {rowCount:1};
    } };} };
    const result=await applyEvent(pool,parseEvent(body("Complaint"),topic,identity));
    assert.equal(result.affected,1);assert.ok(committed);
    assert.ok(statements.some(([q])=>q.includes("INSERT INTO public.basubasa_email_suppression")));
    assert.ok(statements.some(([q])=>q.includes("state='cancelled'")));
    assert.ok(!JSON.stringify(statements).includes('BASUBASA_EMAIL_OUTBOX_KEY'));
});
test("Missing SES receipt rolls back and is not acknowledged",async () => {
    let rolledBack=false;
    const pool={async connect(){return {release(){},async query(q){
        if (q.includes("SELECT id FROM public.basubasa_email_outbox")) return {rowCount:0};
        if(q==="ROLLBACK") rolledBack=true; return {rowCount:0};
    }};}};
    await assert.rejects(applyEvent(pool,parseEvent(body("Bounce"),topic,identity)),/UNMATCHED_SES_RECEIPT/);
    assert.ok(rolledBack);
});
test("Existing queue behavior remains disabled by default", () => {
    delete process.env.BASUBASA_EMAIL_OUTBOX_ENABLED;
    assert.equal(require("../services/emailOutbox").queueEnabled(),false);
});

test("Authentic SES subscription setup notices are harmless, not poison messages", () => {
    for (const kind of ["Bounce", "Complaint"]) {
        const sns = JSON.stringify({
            Type: "Notification", TopicArn: topic, MessageId: "setup-id-1",
            Message: JSON.stringify({
                notificationType: "AmazonSnsSubscriptionSucceeded",
                message: `You have successfully subscribed your Amazon SNS topic '${topic}' to receive '${kind}' notifications from Amazon SES for identity 'basubasa.com'.`
            })
        });
        const parsed = parseEvent(sns, topic, identity);
        assert.equal(parsed.type, "ignored");
        assert.equal(parsed.reason, "ses-subscription-setup");
    }
});
test("Forged SES setup notice cannot be silently acknowledged", () => {
    const sns = JSON.stringify({Type: "Notification", TopicArn: topic,
        Message: JSON.stringify({notificationType: "AmazonSnsSubscriptionSucceeded",
            message: "You have successfully subscribed some unrelated destination."})});
    assert.throws(() => parseEvent(sns, topic, identity), /UNTRUSTED_SES_SETUP_NOTICE/);
    assert.throws(() => parseEvent(sns, "arn:aws:sns:ap-south-1:123456789012:other", identity), /UNTRUSTED_SNS_ENVELOPE/);
});
test("AWS SES simulator permanent Bounce payload is parsed without downgrading safety", () => {
    const sns = JSON.stringify({Type: "Notification", TopicArn: topic, MessageId: "aws-sim-1",
        Message: JSON.stringify({notificationType: "Bounce",
            bounce: {bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [
                {emailAddress: "bounce@simulator.amazonses.com", action: "failed", status: "5.1.1"}]},
            mail: {sourceArn: identity, messageId: "010901a13640d2fa-16fe87b7-526a-4ee2-9bbd-da797b575ab1-000000"}})});
    const parsed = parseEvent(sns, topic, identity);
    assert.equal(parsed.type, "bounce");
    assert.deepEqual(parsed.emails, ["bounce@simulator.amazonses.com"]);
});

process.on("exit",()=>{if(savedKey===undefined)delete process.env.BASUBASA_EMAIL_OUTBOX_KEY;else process.env.BASUBASA_EMAIL_OUTBOX_KEY=savedKey;});
