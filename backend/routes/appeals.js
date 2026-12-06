"use strict";
// In-app appeals of moderation decisions (Moderation & Appeals Policy s.5, Terms s.7). Table: SQL 98.
//  User:      GET  /api/appeals/mine            my appeals and their outcomes
//             POST /api/appeals                 { decisionId, reason }  (one per decision, within the window)
//  Moderator: GET  /api/appeals/queue           pending appeals (no appellant identity is returned)
//             POST /api/appeals/:id/decide      { outcome: 'upheld'|'rejected', note }
// A person always decides. The result is also recorded as an appeal_upheld / appeal_rejected transparency record so
// the user sees it under Settings -> Decisions about my content. Nobody may decide their own appeal.
const { logError: logFailureSafely } = require("../services/safeErrorLog");
const express = require("express");
const pool = require("../db");
const requireAuth = require("../middleware/auth");
const requireModerator = require("../middleware/requireModerator");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const { assertModerationActorInTransaction, sendModerationAuthFailure } = require("../services/moderationActorTransactionGuard");

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_TEXT = 20, MAX_TEXT = 2000;
const reply = (res, status, error) => res.status(status).json({ success: false, error });
const validText = v => typeof v === "string" && v.trim().length >= MIN_TEXT && v.trim().length <= MAX_TEXT ? v.trim() : null;
const missingTable = e => e && e.code === "42P01";

router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

router.get("/mine", requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, decision_id AS "decisionId", status, decision_note AS "decisionNote",
              created_at AS "createdAt", decided_at AS "decidedAt"
         FROM public.basubasa_moderation_appeals WHERE account_id = $1
        ORDER BY created_at DESC LIMIT 50`, [req.user.id]);
    return res.json({ success: true, appeals: r.rows });
  } catch (e) {
    if (missingTable(e)) return res.json({ success: true, appeals: [], unavailable: true });
    logFailureSafely("api.route", "Appeal list error:", e.code || "error");
    return reply(res, 500, "Could not load appeals");
  }
});

router.post("/", requireAuth, async (req, res) => {
  const decisionId = req.body?.decisionId;
  const reason = validText(req.body?.reason);
  if (typeof decisionId !== "string" || !UUID.test(decisionId)) return reply(res, 400, "Invalid decision");
  if (!reason) return reply(res, 400, `Please explain why in ${MIN_TEXT} to ${MAX_TEXT} characters`);
  try {
    const out = await accountWriterTransaction(pool, [req.user.id], async client => {
      const d = await client.query(
        `SELECT decision_type, appeal_available,
                clock_timestamp() <= COALESCE(appeal_deadline_at, decided_at + interval '183 days') AS open
           FROM public.basubasa_moderation_transparency WHERE id = $1 AND affected_account_id = $2`,
        [decisionId, req.user.id]);
      if (d.rowCount !== 1) return { status: 404, error: "Decision not found" };
      const row = d.rows[0];
      if (!row.appeal_available || ["appeal_upheld", "appeal_rejected"].includes(row.decision_type))
        return { status: 409, error: "This decision cannot be appealed" };
      if (!row.open) return { status: 409, error: "The appeal window for this decision has closed" };
      const ins = await client.query(
        `INSERT INTO public.basubasa_moderation_appeals (decision_id, account_id, reason)
         VALUES ($1, $2, $3) ON CONFLICT (decision_id) DO NOTHING
         RETURNING id, created_at AS "createdAt"`, [decisionId, req.user.id, reason]);
      if (ins.rowCount !== 1) return { status: 409, error: "You have already asked for a review of this decision" };
      return { appeal: ins.rows[0] };
    }, { user: req.user, allowRestricted: true });
    if (out.error) return reply(res, out.status, out.error);
    return res.status(201).json({ success: true, appeal: out.appeal,
      notice: "Thanks. A person will review this decision, usually within 14 days. You'll see the result here." });
  } catch (e) {
    if (e.code === "SOCIAL_AUTHORIZATION_DENIED") return reply(res, 401, "Authorization expired");
    if (missingTable(e)) return reply(res, 503, "Appeals are not available yet. Please email appeals@basubasa.com");
    logFailureSafely("api.route", "Appeal submit error:", e.code || "error");
    return reply(res, 500, "Could not submit the appeal");
  }
});

router.get("/queue", requireAuth, requireModerator, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT a.id, a.reason, a.created_at AS "createdAt",
              t.id AS "decisionId", t.decision_type AS "decisionType", t.legal_basis AS "legalBasis",
              t.explanation, t.affected_content_type AS "contentType", t.affected_content_id AS "contentId",
              t.automated_detection AS "automatedDetection", t.decided_at AS "decidedAt",
              (t.decided_by_account_id IS NOT DISTINCT FROM $1::uuid) AS "youDecided",
              (a.account_id IS NOT DISTINCT FROM $1::uuid) AS "yourOwn"
         FROM public.basubasa_moderation_appeals a
         JOIN public.basubasa_moderation_transparency t ON t.id = a.decision_id
        WHERE a.status = 'pending' ORDER BY a.created_at LIMIT 100`, [req.user.id]);
    return res.json({ success: true, appeals: r.rows });
  } catch (e) {
    if (missingTable(e)) return res.json({ success: true, appeals: [], unavailable: true });
    logFailureSafely("api.route", "Appeal queue error:", e.code || "error");
    return reply(res, 500, "Could not load appeals");
  }
});

router.post("/:id/decide", requireAuth, requireModerator, async (req, res) => {
  const { id } = req.params;
  const outcome = req.body?.outcome;
  const note = validText(req.body?.note);
  if (!UUID.test(id) || !["upheld", "rejected"].includes(outcome)) return reply(res, 400, "Invalid appeal decision");
  if (!note) return reply(res, 400, `Explain the outcome to the user in ${MIN_TEXT} to ${MAX_TEXT} characters`);

  const client = await pool.connect().catch(() => null);
  if (!client) return reply(res, 503, "Appeals unavailable");
  const state = { began: false, commitAttempted: false, committed: false, discardError: null };
  const rollback = async () => {
    if (!state.began || state.commitAttempted) return;
    state.began = false;
    try { await client.query("ROLLBACK"); } catch (e) { state.discardError ||= e; }
  };
  try {
    await client.query("BEGIN"); state.began = true;
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL statement_timeout = '15s'");
    await assertModerationActorInTransaction(client, req);
    const a = await client.query(
      `SELECT a.id, a.account_id, t.legal_basis, t.affected_content_type, t.affected_content_id,
              t.affected_account_id, t.report_id, t.decided_by_account_id
         FROM public.basubasa_moderation_appeals a
         JOIN public.basubasa_moderation_transparency t ON t.id = a.decision_id
        WHERE a.id = $1 AND a.status = 'pending' FOR UPDATE OF a`, [id]);
    if (a.rowCount !== 1) { await rollback(); return reply(res, 404, "Appeal not found or already decided"); }
    const ap = a.rows[0];
    if (ap.account_id === req.user.id) { await rollback(); return reply(res, 403, "You cannot decide your own appeal"); }
    const sameReviewer = ap.decided_by_account_id === req.user.id;
    const result = await client.query(
      `INSERT INTO public.basubasa_moderation_transparency
         (report_id, decision_type, legal_basis, explanation, affected_content_type, affected_content_id,
          affected_account_id, decided_by_account_id, appeal_available)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false) RETURNING id`,
      [ap.report_id, outcome === "upheld" ? "appeal_upheld" : "appeal_rejected", ap.legal_basis,
       `Appeal ${outcome === "upheld" ? "accepted: the decision was reversed" : "reviewed: the decision stands"}. ${note}`.slice(0, 4000),
       ap.affected_content_type, ap.affected_content_id, ap.affected_account_id, req.user.id]);
    const upd = await client.query(
      `UPDATE public.basubasa_moderation_appeals
          SET status = $2, decided_by_account_id = $3, same_reviewer = $4, decision_note = $5,
              result_decision_id = $6, decided_at = clock_timestamp()
        WHERE id = $1 AND status = 'pending'`, [id, outcome, req.user.id, sameReviewer, note, result.rows[0].id]);
    if (upd.rowCount !== 1) throw new Error("Appeal decision was not applied");
    await assertModerationActorInTransaction(client, req);
    state.commitAttempted = true;
    try { await client.query("COMMIT"); state.committed = true; } catch (e) { state.discardError ||= e; throw e; }
    return res.json({ success: true, outcome, sameReviewer });
  } catch (e) {
    await rollback();
    if (sendModerationAuthFailure(res, e, state)) return;
    if (missingTable(e)) return reply(res, 503, "Appeals are not installed yet");
    logFailureSafely("api.route", "Appeal decide error:", e.code || "error");
    return reply(res, 500, "Could not record the appeal decision");
  } finally {
    try { client.release(state.discardError || undefined); } catch { /* connection already gone */ }
  }
});

module.exports = router;
