"use strict";
const { deliver } = require("./emailTransport");

function baseUrl() {
    const value = process.env.PUBLIC_BASE_URL || "https://basubasa.com";
    if (!/^https:\/\/[^/?#]+\/?$/.test(value)) throw new Error("INVALID_PUBLIC_BASE_URL");
    return value.replace(/\/$/, "");
}

function compose(kind, to, payload) {
    if (kind === "verification") {
        const url = `${baseUrl()}/verify-email/?token=${encodeURIComponent(payload.token)}`;
        return { to, subject: "Verify your Basubasa email",
            text: `Welcome to Basubasa.\n\nVerify your email address by opening this link:\n${url}\n\nThis verification link expires in 24 hours.\n\nIf you did not create a Basubasa account, you can ignore this email.`,
            html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:25px"><h2>Verify your Basubasa email</h2><p>Welcome to Basubasa. Please verify your email address to finish setting up your account.</p><p><a href="${url}">Verify Email</a></p><p>This link expires in 24 hours.</p><p>If you did not create this account, ignore this email.</p></div>` };
    }
    if (kind === "password-reset") {
        const url = `${baseUrl()}/reset-password/?token=${encodeURIComponent(payload.token)}`;
        return { to, subject: "Reset your Basubasa password",
            text: `You requested a password reset for your Basubasa account.\n\nOpen this link to reset your password:\n${url}\n\nThis link expires in 30 minutes.\n\nIf you did not request this, you can ignore this email.`,
            html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:25px"><h2>Reset your Basubasa password</h2><p>We received a request to reset your password.</p><p><a href="${url}">Reset Password</a></p><p>This link expires in 30 minutes.</p><p>If you did not request this, ignore this email.</p></div>` };
    }
    if (kind === "email-change-proof") {
        const url = `${baseUrl()}/change-email/?token=${encodeURIComponent(payload.token)}`;
        return { to, subject: "Confirm your Basubasa email change",
            text: `A request was made to change your Basubasa email address.\n\nConfirm your new email here:\n${url}\n\nThis link expires in 30 minutes. If this was not you, do not open the link.` };
    }
    if (kind === "email-change-notice") {
        return { to, subject: "Your Basubasa email address was changed",
            text: `The email address on your Basubasa account was changed to ${payload.newEmail}.\n\nIf you did not make this change, contact Basubasa support immediately.` };
    }
    throw new Error("INVALID_EMAIL_KIND");
}

async function sendVerificationEmail(to, token) {
    return deliver(compose("verification", to, { token }));
}
async function sendPasswordResetEmail(to, token) {
    return deliver(compose("password-reset", to, { token }));
}
async function sendEmailChangeVerification(to, token) {
    return deliver(compose("email-change-proof", to, { token }));
}
async function sendEmailChangeNotice(to, newEmail) {
    return deliver(compose("email-change-notice", to, { newEmail }));
}

module.exports = { sendVerificationEmail, sendPasswordResetEmail,
    sendEmailChangeVerification, sendEmailChangeNotice, compose };
