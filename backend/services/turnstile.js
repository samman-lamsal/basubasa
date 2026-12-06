'use strict';
// T-1 (REVIEW ONLY): Cloudflare Turnstile verification for abuse-prone public endpoints (sign-up, public legal notices).
// Lesson from small social networks: bot sign-up waves hit servers without a challenge, and verification emails to
// fake addresses bounced until the mail provider blocked the domain. The challenge runs BEFORE any account or email.
//
// Configuration:
//   BASUBASA_TURNSTILE_SECRET    secret key from Cloudflare (secrets store; never in the repo)
//   BASUBASA_TURNSTILE_REQUIRED  '1' = enforce (required in staging/production; startup refuses without a secret)
//   BASUBASA_TURNSTILE_HOSTNAMES optional comma list; when set, the token's hostname must match
// Behaviour: missing/invalid token -> 403 TURNSTILE_FAILED; Cloudflare unreachable/timeout -> 503 (fail closed,
// never a silent pass). Not enforced only when BASUBASA_TURNSTILE_REQUIRED is not '1' (local development/tests).
const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5000;

function config(env = process.env) {
  const required = env.BASUBASA_TURNSTILE_REQUIRED === '1';
  const secret = env.BASUBASA_TURNSTILE_SECRET || '';
  if (required && !secret) throw new Error('BASUBASA_TURNSTILE_SECRET required when BASUBASA_TURNSTILE_REQUIRED=1');
  const hostnames = (env.BASUBASA_TURNSTILE_HOSTNAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return {required, secret, hostnames};
}

async function verifyToken(token, {secret, remoteip, expectedAction, hostnames = [], fetchImpl = globalThis.fetch}) {
  if (typeof token !== 'string' || token.length < 10 || token.length > 2048) return {ok: false, reason: 'missing'};
  const body = new URLSearchParams({secret, response: token});
  if (remoteip) body.set('remoteip', remoteip);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let data;
  try {
    const r = await fetchImpl(VERIFY_URL, {method: 'POST', body, signal: ctrl.signal,
      headers: {'content-type': 'application/x-www-form-urlencoded'}});
    if (!r.ok) return {ok: false, reason: 'unavailable'};
    data = await r.json();
  } catch {
    return {ok: false, reason: 'unavailable'};
  } finally { clearTimeout(timer); }
  if (!data || data.success !== true) return {ok: false, reason: 'rejected'};
  if (expectedAction && data.action && data.action !== expectedAction) return {ok: false, reason: 'action'};
  if (hostnames.length && !hostnames.includes(String(data.hostname || '').toLowerCase())) return {ok: false, reason: 'hostname'};
  return {ok: true};
}

/** Express middleware. `action` must match the widget's data-action. `when(req)` limits it to some requests. */
function requireTurnstile(action, {when = () => true, env = process.env, fetchImpl} = {}) {
  const cfg = config(env);
  return async (req, res, next) => {
    if (!cfg.required || !when(req)) return next();
    const token = (req.body && req.body.turnstileToken) || req.get('cf-turnstile-response');
    const result = await verifyToken(token, {secret: cfg.secret, remoteip: req.ip, expectedAction: action,
      hostnames: cfg.hostnames, fetchImpl});
    if (result.ok) return next();
    if (result.reason === 'unavailable') return res.status(503).json({success: false, code: 'TURNSTILE_UNAVAILABLE',
      error: 'Human verification is temporarily unavailable. Please try again in a moment.'});
    return res.status(403).json({success: false, code: 'TURNSTILE_FAILED',
      error: 'Please complete the human verification and try again.'});
  };
}

module.exports = {config, verifyToken, requireTurnstile, VERIFY_URL};
